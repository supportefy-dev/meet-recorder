importScripts(
  'lib/config.js', 'lib/license.js', 'lib/subscription.js', 'lib/notice.js', 'lib/filename.js', 'lib/settings.js',
  'lib/ai-store.js', 'lib/captions.js', 'lib/ai-api.js',
);

const OFFSCREEN_DOCUMENT = 'offscreen.html';
const MEET_URL_PREFIX = 'https://meet.google.com/';
const MEET_ORIGINS = ['https://meet.google.com/*'];
let creatingOffscreen = null;
let offscreenReady = false;
let readyResolvers = [];

function isReloadDisconnect(error) {
  const message = error?.message || error?.reason?.message || String(error?.reason || error || '');
  return message.includes('Extension context invalidated') || message.includes('Receiving end does not exist');
}

self.addEventListener('unhandledrejection', event => {
  if (isReloadDisconnect(event)) event.preventDefault();
});

self.addEventListener('error', event => {
  if (isReloadDisconnect(event.error || event.message)) event.preventDefault();
});

const defaultState = {
  recording: false,
  phase: 'idle',
  mode: null,
  tabId: null,
  recordingId: null,
  startedAt: null,
  paused: false,
  pausedSince: null,
  pausedAccumMs: 0,
  meetLevel: 0,
  micLevel: 0,
  outputLevel: 0,
  micMuted: true,
  includeMic: false,
  message: 'Ready',
};

async function setState(patch) {
  const current = (await chrome.storage.local.get('recorderState')).recorderState || defaultState;
  await chrome.storage.local.set({ recorderState: { ...current, ...patch } });
}

async function isLicensed() {
  const [licenseStatus, subscriptionStatus] = await Promise.all([MeetRecorderLicense.current(), MeetRecorderSubscription.load()]);
  return MeetRecorderSubscription.pro(licenseStatus, subscriptionStatus, Date.now());
}

// Deletes AI copies older than config.ai.aiCopyHours. Runs when the browser starts, after each
// save and whenever the popup opens; a failure only means the next run tries again.
function cleanupAICopies() {
  MeetRecorderAIStore.cleanup().catch(() => {});
}

// Meet captions for AI notes. While a recording runs with the captions switch on, its captions
// are kept in chrome.storage.session, which outlives this service worker being stopped:
// { recordingId, tabId, blocks: { [id]: { speaker, text, startSec, endSec } }, intervals }.
// blocks hold every caption block folded so far, so the record stays small in long meetings;
// intervals are the times the captions region was on screen. At save they become the captions
// record { recordingId, lines, coverage } in the AI store.
const CAPTIONS_KEY = MeetRecorderConfig.ai.captionsSessionKey;
let captionsQueue = Promise.resolve();

// Runs every change to the captions record in order, so batches never overwrite each other.
function withCaptions(work) {
  const next = captionsQueue.then(work);
  captionsQueue = next.catch(() => {});
  return next;
}

async function readCaptionsWork() {
  return (await chrome.storage.session.get(CAPTIONS_KEY))[CAPTIONS_KEY] || null;
}

function writeCaptionsWork(work) {
  return chrome.storage.session.set({ [CAPTIONS_KEY]: work });
}

// Recorded seconds at now, pauses left out. While paused the clock stands at the pause.
function recordingSec(recorderState, now) {
  const { startedAt, pausedAccumMs, paused, pausedSince } = recorderState || {};
  if (!Number.isFinite(startedAt)) return 0;
  const end = paused && Number.isFinite(pausedSince) ? pausedSince : now;
  return Math.max(0, (end - startedAt - (Number(pausedAccumMs) || 0)) / 1000);
}

// A folded block replayed as its first and last update: fold() turns these back into the same line.
function blockUpdates(id, block) {
  return [
    { id, speaker: block.speaker, text: block.text, atSec: block.startSec },
    { id, speaker: block.speaker, text: block.text, atSec: block.endSec },
  ];
}

// Folds a batch of { id, speaker, text } updates seen at atSec into the folded blocks. The result
// is the same as folding every update since the recording started.
function addCaptionUpdates(blocks, updates, atSec) {
  const fresh = new Map();
  for (const update of updates || []) {
    if (update?.id === undefined || update.id === null) continue;
    const id = String(update.id);
    if (!fresh.has(id)) fresh.set(id, []);
    fresh.get(id).push({ id, speaker: update.speaker, text: update.text, atSec });
  }
  const next = { ...blocks };
  for (const [id, list] of fresh) {
    const [line] = MeetRecorderCaptions.fold([...(next[id] ? blockUpdates(id, next[id]) : []), ...list]);
    if (line) next[id] = line;
  }
  return next;
}

// Opens an interval when the region shows and closes it when it hides.
function setCaptionsVisible(intervals, visible, atSec) {
  const list = [...(intervals || [])];
  const last = list[list.length - 1];
  const open = Boolean(last) && last.endSec === null;
  if (visible && !open) list.push({ startSec: atSec, endSec: null });
  if (!visible && open) list[list.length - 1] = { ...last, endSec: atSec };
  return list;
}

function finalCaptions(work, durationSec) {
  const updates = Object.entries(work.blocks || {}).flatMap(([id, block]) => blockUpdates(id, block));
  return {
    recordingId: work.recordingId,
    lines: MeetRecorderCaptions.fold(updates),
    coverage: MeetRecorderCaptions.coverage(work.intervals, durationSec),
  };
}

// Selectors from /v1/config, or the bundled ones when it does not answer quickly.
async function captionSelectors() {
  let timer = null;
  const fallback = new Promise(resolve => {
    timer = setTimeout(() => resolve({ selectors: { ...MeetRecorderConfig.ai.captionSelectors } }), MeetRecorderConfig.ai.captionsConfigWaitMs);
  });
  try {
    return await Promise.race([MeetRecorderAIApi.client().config(), fallback]);
  } finally {
    clearTimeout(timer);
  }
}

// Starts the captions reader in the recording tab when the switch is on and Meet access is
// granted. Captions are optional: any failure here leaves the meeting on the audio path.
async function startCaptions(recorderState) {
  await withCaptions(() => chrome.storage.session.remove(CAPTIONS_KEY));
  const { tabId, recordingId } = recorderState || {};
  if (!tabId || !recordingId) return;
  const settings = await MeetRecorderSettings.load();
  if (!settings.aiCaptions) return;
  if (!(await chrome.permissions.contains({ origins: MEET_ORIGINS }))) return;
  const { selectors } = await captionSelectors();
  await withCaptions(() => writeCaptionsWork({ recordingId, tabId, blocks: {}, intervals: [] }));
  await chrome.scripting.executeScript({ target: { tabId }, files: ['captions-content.js'] });
  await chrome.tabs.sendMessage(tabId, { type: 'AI_CAPTIONS_START', selectors, batchMs: MeetRecorderConfig.ai.captionsBatchMs });
}

function stopCaptionsReader() {
  return withCaptions(async () => {
    const work = await readCaptionsWork();
    if (work?.tabId) await chrome.tabs.sendMessage(work.tabId, { type: 'AI_CAPTIONS_STOP' }).catch(() => {});
  });
}

// keep: true stores the captions next to the saved recording; false drops them.
function finishCaptions(keep) {
  return withCaptions(async () => {
    const work = await readCaptionsWork();
    if (!work) return;
    await chrome.storage.session.remove(CAPTIONS_KEY);
    if (!keep) return;
    const recording = await MeetRecorderAIStore.getRecording(work.recordingId);
    if (!recording) return;
    await MeetRecorderAIStore.putCaptions(finalCaptions(work, recording.durationSec));
  });
}

// receivedAt is when the message arrived, so a busy queue does not shift the caption times.
function takeCaptions(message, tabId, receivedAt) {
  return withCaptions(async () => {
    const work = await readCaptionsWork();
    if (!work || work.tabId !== tabId) return;
    const recorderState = (await chrome.storage.local.get('recorderState')).recorderState;
    if (!recorderState?.recording || recorderState.recordingId !== work.recordingId) return;
    const atSec = recordingSec(recorderState, receivedAt);
    if (message.type === 'AI_CAPTIONS') {
      if (recorderState.paused) return;
      work.blocks = addCaptionUpdates(work.blocks, message.updates, atSec);
    } else {
      work.intervals = setCaptionsVisible(work.intervals, message.visible === true, atSec);
    }
    await writeCaptionsWork(work);
  });
}

// Follows the recorder through start, stop and save for the captions reader.
async function followCaptions(patch) {
  if (patch.phase === 'recording' && patch.recordingId) {
    const recorderState = (await chrome.storage.local.get('recorderState')).recorderState;
    await startCaptions(recorderState);
    return;
  }
  if (patch.phase === 'saving' || patch.recording === false) await stopCaptionsReader();
  if (patch.phase === 'saved') await finishCaptions(true);
  else if (patch.recording === false) await finishCaptions(false);
}

async function ensureOffscreenDocument() {
  const url = chrome.runtime.getURL(OFFSCREEN_DOCUMENT);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [url],
  });
  if (contexts.length && !creatingOffscreen) {
    offscreenReady = true;
    return;
  }
  if (!creatingOffscreen) {
    offscreenReady = false;
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT,
      reasons: ['USER_MEDIA', 'BLOBS', 'AUDIO_PLAYBACK'],
      justification: 'Record and locally save the user-selected Google Meet tab and microphone.',
    }).finally(() => { creatingOffscreen = null; });
  }
  const creation = creatingOffscreen;
  await creation;
  await waitForOffscreenReady();
}

async function waitForOffscreenReady() {
  if (offscreenReady) return;
  await new Promise((resolve, reject) => {
    const entry = {
      resolve: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    const timer = setTimeout(() => {
      readyResolvers = readyResolvers.filter(item => item !== entry);
      reject(new Error('Recorder engine took too long to initialize.'));
    }, 2500);
    readyResolvers.push(entry);
  });
}

async function sendToOffscreen(message) {
  await ensureOffscreenDocument();
  return chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
}

async function startRecordingOnTab(tab) {
  if (!tab?.id || !tab.url?.startsWith(MEET_URL_PREFIX)) {
    throw new Error('Open the Google Meet tab, then try again.');
  }
  await ensureOffscreenDocument();
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  await setState({
    ...defaultState,
    phase: 'starting',
    mode: 'audio',
    tabId: tab.id,
    message: 'Connecting to Meet audio...',
  });
  const result = await sendToOffscreen({ type: 'START_RECORDING', streamId, mode: 'audio', tabId: tab.id, title: tab.title || '' });
  if (!result?.ok) throw new Error(result?.error || 'Recorder engine could not start.');
}

chrome.runtime.onInstalled.addListener(() => {
  setState(defaultState).catch(() => {});
  cleanupAICopies();
});

chrome.runtime.onStartup.addListener(cleanupAICopies);

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'toggle-recording') return;
  try {
    if (!(await isLicensed())) {
      await chrome.tabs.create({ url: `${chrome.runtime.getURL('options.html')}#pro` });
      return;
    }
    const recorderState = (await chrome.storage.local.get('recorderState')).recorderState || defaultState;
    if (recorderState.recording) {
      await sendToOffscreen({ type: 'STOP_RECORDING' });
      return;
    }
    const accepted = (await chrome.storage.local.get('recordingNoticeAccepted')).recordingNoticeAccepted;
    if (MeetRecorderNotice.needsRecordingNotice(accepted)) return;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await startRecordingOnTab(tab);
  } catch (error) {
    await setState({ recording: false, phase: 'error', message: error.message }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'offscreen') return false;
  if (message.type === 'OFFSCREEN_READY') {
    offscreenReady = true;
    readyResolvers.splice(0).forEach(item => item.resolve());
    try { sendResponse({ ok: true }); } catch (_) {}
    return false;
  }
  if (message.type === 'READ_STORAGE') {
    const allowed = [MeetRecorderConfig.licenseStorageKey, MeetRecorderConfig.settingsStorageKey, MeetRecorderConfig.ai.subscriptionStorageKey];
    const keys = [].concat(message.keys).filter(key => allowed.includes(key));
    chrome.storage.local.get(keys)
      .then(values => sendResponse({ ok: true, values }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'AI_CAPTIONS' || message.type === 'AI_CAPTIONS_VISIBLE') {
    takeCaptions(message, sender.tab?.id, Date.now()).catch(() => {});
    return false;
  }
  if (message.type === 'AI_OPEN_NOTES') {
    const id = typeof message.recordingId === 'string' ? message.recordingId : '';
    chrome.tabs.create({ url: chrome.runtime.getURL(`notes.html?id=${encodeURIComponent(id)}`) })
      .then(() => sendResponse({ ok: true }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'AI_CLEANUP') {
    cleanupAICopies();
    try { sendResponse({ ok: true }); } catch (_) {}
    return false;
  }
  (async () => {
    if (message.type === 'PREPARE') {
      await ensureOffscreenDocument();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'START_RECORDING') {
      await ensureOffscreenDocument();
      const tab = message.tabId ? await chrome.tabs.get(message.tabId).catch(() => null) : null;
      await setState({
        ...defaultState,
        phase: 'starting',
        mode: message.mode,
        tabId: message.tabId,
        message: 'Connecting to Meet audio...',
      });
      const result = await sendToOffscreen({ ...message, title: tab?.title || '' });
      if (!result?.ok) throw new Error(result?.error || 'Recorder engine could not start.');
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'STOP_RECORDING') {
      const result = await sendToOffscreen({ type: 'STOP_RECORDING' });
      if (!result?.ok) throw new Error(result?.error || 'Recorder engine could not stop.');
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'PAUSE_RECORDING' || message.type === 'RESUME_RECORDING') {
      if (!(await isLicensed())) {
        sendResponse({ ok: false, error: 'Pause and resume need Recorder Pro.' });
        return;
      }
      const result = await sendToOffscreen({ type: message.type });
      sendResponse(result || { ok: true });
      return;
    }

    if (message.type === 'DOWNLOAD_RECORDING') {
      const downloadId = await chrome.downloads.download({
        url: message.url,
        filename: message.filename,
        saveAs: false,
      });
      sendResponse({ ok: true, downloadId });
      return;
    }

    if (message.type === 'ENABLE_MIC' || message.type === 'SET_MIC_MUTED' || message.type === 'SWITCH_MIC') {
      const result = await sendToOffscreen(message);
      sendResponse(result || { ok: true });
      return;
    }

    if (message.type === 'RECORDER_STATE') {
      await setState(message.state);
      if (message.state.recording === true) {
        await chrome.action.setBadgeBackgroundColor({ color: message.state.paused ? '#c08a2e' : '#ff5e68' });
        await chrome.action.setBadgeText({ text: message.state.paused ? 'PAUS' : 'REC' });
      } else if (message.state.recording === false) {
        await chrome.action.setBadgeText({ text: '' });
      }
      if (message.state.phase === 'saved') cleanupAICopies();
      followCaptions(message.state).catch(() => {});
      sendResponse({ ok: true });
    }
  })().catch(async error => {
    await setState({ recording: false, phase: 'error', message: error.message }).catch(() => {});
    try { sendResponse({ ok: false, error: error.message }); } catch (_) {}
  });
  return true;
});
