const $ = selector => document.querySelector(selector);
const config = MeetRecorderConfig;
const fmt = MeetRecorderFormat;
const MEET_URL = 'https://meet.google.com/';

const ui = {
  proBadge: $('#proBadge'), stateLabel: $('#stateLabel'), banner: $('#banner'),
  hero: $('#hero'), clock: $('#clock'), hearText: $('#hearText'), wave: $('#wave'),
  limit: $('#limit'), limitLabel: $('#limitLabel'), limitLeft: $('#limitLeft'), limitBar: $('#limitBar'),
  savedCard: $('#savedCard'), savedTitle: $('#savedTitle'), savedName: $('#savedName'), savedMeta: $('#savedMeta'),
  savedMicHint: $('#savedMicHint'), showFileButton: $('#showFileButton'), newRecordingButton: $('#newRecordingButton'),
  modes: $('#modes'), videoPro: $('#videoPro'), modeChip: $('#modeChip'),
  micRow: $('#micRow'), micDevice: $('#micDevice'), micDeviceLabel: $('#micDeviceLabel'), micSwitch: $('#micSwitch'),
  cta: $('#cta'), ctaLabel: $('#ctaLabel'), shortcutHint: $('#shortcutHint'),
  tools: $('#tools'), micTool: $('#micTool'), micToolLabel: $('#micToolLabel'), micToolPro: $('#micToolPro'), micToolMenu: $('#micToolMenu'),
  pauseTool: $('#pauseTool'), pauseLabel: $('#pauseLabel'), pausePro: $('#pausePro'), pauseIcon: $('#pauseIcon'),
  status: $('#status'), scrim: $('#scrim'),
  noticeSheet: $('#noticeSheet'), noticeAccept: $('#noticeAccept'),
  micSheet: $('#micSheet'), micList: $('#micList'),
  proSheet: $('#proSheet'), proReason: $('#proReason'), proKeepsRunning: $('#proKeepsRunning'), proPrice: $('#proPrice'), proGet: $('#proGet'),
};

const PILL = { idle: 'Ready', notmeet: 'Not on Meet', arming: 'Starting', recording: 'Recording', paused: 'Paused', saving: 'Saving', saved: 'Saved', error: 'Problem' };
const PAUSE_ICON = '<rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/>';
const PLAY_ICON = '<path d="M8 5.5v13a1 1 0 001.5.86l10.5-6.5a1 1 0 000-1.72L9.5 4.64A1 1 0 008 5.5z"/>';
const ALERT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>';

let latest = {};
let view = 'idle';
let licensed = false;
let onMeet = null;
let mode = 'audio';
let micAtStart = false;
let micPermission = false;
let microphones = [];
let selectedMicId = 'default';
let statusTimer = null;
let openSheet = null;

function say(text) {
  ui.status.textContent = text;
  clearTimeout(statusTimer);
  if (text) statusTimer = setTimeout(() => { ui.status.textContent = ''; }, 6000);
}

function friendlyMicName(label, fallback = 'Microphone') {
  return (label || fallback)
    .replace(/^(Default|Communications)\s*-\s*/i, '')
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
    .replace(/^Microphone\s*\((?:\d+\s*-\s*)?(.+)\)$/i, '$1')
    .trim();
}

/* ---------- clock with rolling digits ---------- */
let clockText = '';
function setClock(seconds) {
  const text = fmt.clock(seconds);
  if (text === clockText) return;
  if (text.length !== clockText.length) {
    ui.clock.replaceChildren(...[...text].map(char => {
      const slot = document.createElement('span');
      if (char === ':') { slot.className = 'sep'; return slot; }
      slot.className = 'digit';
      const column = document.createElement('span');
      for (let digit = 0; digit < 10; digit += 1) {
        const face = document.createElement('b');
        face.textContent = String(digit);
        column.append(face);
      }
      slot.append(column);
      return slot;
    }));
  }
  [...text].forEach((char, index) => {
    const column = ui.clock.children[index].firstElementChild;
    if (column && char !== ':') column.style.transform = `translateY(-${Number(char)}em)`;
  });
  clockText = text;
  ui.clock.setAttribute('aria-label', `Recording time ${text}`);
}

/* ---------- live waveform ---------- */
const BAR_COUNT = 46;
const levels = new Array(BAR_COUNT).fill(0);
let shownLevels = new Array(BAR_COUNT).fill(0);
let lastPush = 0;

function pushLevel(level) {
  levels.shift();
  levels.push(Math.min(1, Math.sqrt(Math.max(0, level || 0)) * 1.15));
  lastPush = performance.now();
}

function drawWave(time) {
  const canvas = ui.wave;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  const styles = getComputedStyle(document.body);
  const live = view === 'recording';
  const color = view === 'paused' ? styles.getPropertyValue('--warn')
    : live && document.body.classList.contains('hearing') ? styles.getPropertyValue('--live')
    : styles.getPropertyValue('--line-strong');
  const gap = 3;
  const barWidth = (width - gap * (BAR_COUNT - 1)) / BAR_COUNT;
  const slide = live ? Math.min(1, (time - lastPush) / 400) : 0;
  shownLevels = shownLevels.map((value, index) => value + (levels[index] - value) * .25);
  context.fillStyle = color.trim();
  for (let index = 0; index < BAR_COUNT; index += 1) {
    const breathing = live ? 0 : (Math.sin(time / 650 + index * .35) + 1) * .045;
    const level = Math.max(shownLevels[index], breathing, .04);
    const barHeight = Math.max(3, level * height);
    const x = index * (barWidth + gap) - slide * (barWidth + gap) + (live ? barWidth + gap : 0);
    if (x + barWidth < 0 || x > width) continue;
    context.globalAlpha = live ? .35 + .65 * (index / BAR_COUNT) : .9;
    context.beginPath();
    context.roundRect(x, (height - barHeight) / 2, barWidth, barHeight, barWidth / 2);
    context.fill();
  }
  requestAnimationFrame(drawWave);
}

/* ---------- state to view ---------- */
function viewFor(state) {
  if (state.recording) return state.paused ? 'paused' : 'recording';
  if (state.phase === 'starting') return 'arming';
  if (state.phase === 'saving') return 'saving';
  if (state.phase === 'saved' && state.lastSave) return 'saved';
  if (state.phase === 'error') return 'error';
  if (onMeet === false) return 'notmeet';
  return 'idle';
}

function renderBanner(state, progress) {
  const banner = ui.banner;
  banner.className = 'banner';
  let html = '';
  if (view === 'notmeet') {
    banner.classList.add('info');
    html = `${ALERT_ICON}<span><b>Open a Google Meet call first</b><p>Start or join a call, then open the recorder from that tab.</p></span>`;
  } else if (view === 'error') {
    banner.classList.add('err');
    html = `${ALERT_ICON}<span><b>That did not work</b><p></p></span><button type="button" class="btn" data-dismiss>OK</button>`;
  } else if ((view === 'recording' || view === 'paused') && !licensed && progress.warn) {
    banner.classList.add('warn');
    html = `${ALERT_ICON}<span><b>${progress.leftLabel} on the free plan</b><p>The recording saves itself at ${config.freeLimits.maxMinutes} minutes.</p></span><button type="button" class="btn" data-pro="limit">Remove limit</button>`;
  }
  banner.hidden = !html;
  if (html && banner.dataset.html !== html + view) {
    banner.innerHTML = html;
    banner.dataset.html = html + view;
  }
  if (view === 'error') banner.querySelector('p').textContent = state.message || 'Something went wrong. Try again.';
}

function render(state = latest) {
  latest = state || {};
  view = viewFor(latest);
  const recording = view === 'recording' || view === 'paused';
  document.body.dataset.view = view;
  ui.stateLabel.textContent = PILL[view];
  ui.proBadge.hidden = !licensed;

  const seconds = fmt.elapsedSeconds(latest, Date.now());
  setClock(seconds);
  const hearing = view === 'recording' && latest.outputLevel > .004;
  document.body.classList.toggle('hearing', hearing);
  ui.hearText.textContent = {
    idle: 'Ready', notmeet: 'No call yet', arming: 'Connecting', saving: 'Finishing',
    paused: 'Paused', error: 'Ready', saved: 'Done',
  }[view] || (hearing ? 'Hearing the call' : 'Waiting for sound');

  const progress = fmt.freeProgress(seconds, config);
  ui.limit.classList.toggle('pro', licensed);
  ui.limit.classList.toggle('warn', !licensed && recording && progress.warn);
  if (licensed) {
    ui.limitLabel.textContent = 'Pro · no time limit';
    ui.limitLeft.textContent = '';
  } else if (recording) {
    ui.limitLabel.textContent = 'Free plan';
    ui.limitLeft.textContent = progress.leftLabel;
  } else {
    ui.limitLabel.textContent = `Free plan · audio up to ${config.freeLimits.maxMinutes} min`;
    ui.limitLeft.textContent = '';
  }
  ui.limitBar.style.transform = `scaleX(${recording && !licensed ? progress.ratio : 0})`;

  renderBanner(latest, progress);

  const saved = view === 'saved';
  ui.hero.hidden = saved;
  ui.savedCard.hidden = !saved;
  if (saved) {
    const info = latest.lastSave;
    const custom = latest.message && !/^Saved \d/.test(latest.message) ? latest.message : '';
    ui.savedTitle.textContent = custom || 'Saved to Downloads';
    ui.savedName.textContent = fmt.baseName(info.filename);
    ui.savedMeta.textContent = [fmt.clock(info.durationMs / 1000), fmt.bytes(info.bytes), info.fileCount > 1 ? `${info.fileCount} files` : ''].filter(Boolean).join(' · ');
    ui.savedMicHint.hidden = Boolean(info.micUsed);
    renderAIButton();
  }

  const setupView = ['idle', 'notmeet', 'error', 'arming'].includes(view);
  ui.modes.hidden = !setupView;
  ui.modes.querySelectorAll('button').forEach(button => { button.disabled = view === 'arming'; });
  ui.videoPro.hidden = licensed;
  ui.modeChip.hidden = !(recording || view === 'saving');
  ui.modeChip.textContent = `${latest.mode === 'video' ? 'Video' : 'Audio'} recording · ${latest.includeMic ? 'call and your mic' : 'call only'}`;

  ui.micRow.hidden = !setupView;
  renderMicRow();

  ui.cta.disabled = view === 'arming' || view === 'saving';
  ui.ctaLabel.textContent = recording ? 'Stop and save'
    : view === 'arming' ? 'Starting'
    : view === 'saving' ? (latest.message || 'Saving')
    : view === 'notmeet' || (view === 'error' && onMeet === false) ? 'Open Google Meet'
    : 'Start recording';
  ui.shortcutHint.hidden = !ui.shortcutHint.textContent || !(view === 'idle' || recording);

  ui.tools.hidden = !recording;
  if (recording) renderTools();
}

function renderMicRow() {
  const on = micAtStart && micPermission;
  ui.micSwitch.setAttribute('aria-checked', String(on));
  const selected = microphones.find(device => device.deviceId === selectedMicId) || microphones[0];
  ui.micDeviceLabel.textContent = on
    ? (selected ? friendlyMicName(selected.label) : 'Default microphone')
    : 'Off: only the call is recorded';
  ui.micDevice.disabled = !on || microphones.length < 2;
}

function renderTools() {
  const includeMic = Boolean(latest.includeMic);
  const lockedOn = includeMic && !licensed;
  ui.micTool.classList.toggle('on', includeMic && !latest.micMuted);
  ui.micTool.classList.toggle('muted', includeMic && latest.micMuted && licensed);
  ui.micToolLabel.textContent = !includeMic ? 'Add my mic' : lockedOn ? 'Mic on' : latest.micMuted ? 'Unmute' : 'Mute mic';
  ui.micToolPro.hidden = !lockedOn;
  ui.micToolMenu.hidden = !(includeMic && licensed && microphones.length > 1);
  ui.pauseLabel.textContent = latest.paused ? 'Resume' : 'Pause';
  ui.pauseIcon.innerHTML = latest.paused ? PLAY_ICON : PAUSE_ICON;
  ui.pausePro.hidden = licensed;
  ui.pauseTool.classList.toggle('active-pause', Boolean(latest.paused));
}

/* ---------- sheets ---------- */
function showSheet(sheet) {
  if (openSheet) openSheet.hidden = true;
  openSheet = sheet;
  sheet.hidden = false;
  ui.scrim.hidden = false;
  (sheet.querySelector('.btn-primary, .btn-brand, .mic-option[aria-selected="true"], button') || sheet).focus();
}

function closeSheet() {
  if (!openSheet) return;
  openSheet.hidden = true;
  ui.scrim.hidden = true;
  openSheet = null;
  ui.cta.focus();
}

function showPro(reason) {
  ui.proReason.textContent = reason;
  ui.proKeepsRunning.hidden = !(view === 'recording' || view === 'paused');
  showSheet(ui.proSheet);
}

function renderMicList() {
  ui.micList.replaceChildren(...microphones.map((device, index) => {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'mic-option';
    option.setAttribute('role', 'option');
    const selected = device.deviceId === selectedMicId;
    option.setAttribute('aria-selected', String(selected));
    const route = device.deviceId === 'default' ? 'System default'
      : /^Communications\s*-\s*/i.test(device.label) ? 'Calls default' : 'Connected device';
    option.innerHTML = `<i>${selected ? '✓' : ''}</i><span><b></b><small>${route}</small></span>`;
    option.querySelector('b').textContent = friendlyMicName(device.label, `Microphone ${index + 1}`);
    option.addEventListener('click', () => chooseMic(device.deviceId));
    return option;
  }));
}

async function chooseMic(deviceId) {
  selectedMicId = deviceId;
  await chrome.storage.local.set({ selectedMicId: deviceId });
  renderMicList();
  renderMicRow();
  const recording = view === 'recording' || view === 'paused';
  if (!recording || !latest.includeMic) { closeSheet(); return; }
  if (!licensed) { showPro('Switching the mic mid-call needs Pro'); return; }
  closeSheet();
  say('Switching microphone');
  const result = await chrome.runtime.sendMessage({ type: 'SWITCH_MIC', deviceId }).catch(error => ({ ok: false, error: error.message }));
  say(result?.ok ? 'Microphone switched' : (result?.error || 'Could not switch microphones.'));
}

/* ---------- data loading ---------- */
async function loadMicrophones() {
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audioinput');
    microphones = devices.every(device => !device.label) ? [] : devices;
    if (microphones.length && !microphones.some(device => device.deviceId === selectedMicId)) selectedMicId = microphones[0].deviceId;
  } catch {
    microphones = [];
  }
  renderMicList();
  render();
}

async function loadLicense() {
  const [licenseStatus, subscriptionStatus] = await Promise.all([MeetRecorderLicense.current(), MeetRecorderSubscription.load()]);
  licensed = MeetRecorderSubscription.pro(licenseStatus, subscriptionStatus, Date.now());
  render();
}

async function loadShortcut() {
  const commands = await chrome.commands.getAll();
  const shortcut = commands.find(command => command.name === 'toggle-recording')?.shortcut || '';
  ui.shortcutHint.textContent = shortcut.replace('Shift', '⇧').replace(/\+/g, '');
  ui.shortcutHint.classList.toggle('locked', !licensed);
  ui.shortcutHint.title = licensed ? `Start or stop with ${shortcut}` : `Pro: start or stop with ${shortcut}`;
  render();
}

async function detectMeetTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  onMeet = Boolean(tab?.url?.startsWith(MEET_URL));
  render();
  return tab;
}

/* ---------- actions ---------- */
async function setPhaseIdle() {
  await chrome.storage.local.set({ recorderState: { ...latest, phase: 'idle', message: 'Ready' } });
}

async function beginRecording() {
  ui.cta.disabled = true;
  try {
    const tab = await detectMeetTab();
    if (!onMeet) return;
    await chrome.runtime.sendMessage({ type: 'PREPARE' });
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const result = await chrome.runtime.sendMessage({ type: 'START_RECORDING', streamId, mode, tabId: tab.id, includeMic: false });
    if (!result?.ok) throw new Error(result?.error || 'Could not start recording.');
    if (micAtStart && micPermission) {
      const mic = await chrome.runtime.sendMessage({ type: 'ENABLE_MIC', deviceId: selectedMicId });
      if (!mic?.ok) say('Recording the call. Your mic could not be added.');
    }
  } catch (error) {
    await chrome.storage.local.set({ recorderState: { ...latest, recording: false, phase: 'error', message: error.message } });
  } finally {
    ui.cta.disabled = false;
  }
}

async function startFlow() {
  const accepted = (await chrome.storage.local.get('recordingNoticeAccepted')).recordingNoticeAccepted;
  if (MeetRecorderNotice.needsRecordingNotice(accepted)) {
    showSheet(ui.noticeSheet);
    return;
  }
  await beginRecording();
}

ui.cta.addEventListener('click', async () => {
  if (view === 'recording' || view === 'paused') {
    ui.cta.disabled = true;
    await chrome.runtime.sendMessage({ type: 'STOP_RECORDING' });
    ui.cta.disabled = false;
    return;
  }
  if (onMeet === false) {
    await chrome.tabs.create({ url: MEET_URL });
    window.close();
    return;
  }
  await startFlow();
});

ui.noticeAccept.addEventListener('click', async () => {
  await chrome.storage.local.set({ recordingNoticeAccepted: true });
  closeSheet();
  await beginRecording();
});

ui.modes.addEventListener('click', event => {
  const button = event.target.closest('button[data-mode]');
  if (!button) return;
  if (button.dataset.mode === 'video' && !licensed) { showPro('Video recording is a Pro feature'); return; }
  mode = button.dataset.mode;
  ui.modes.classList.toggle('video', mode === 'video');
  ui.modes.querySelectorAll('button[data-mode]').forEach(item => item.setAttribute('aria-checked', String(item === button)));
});

async function openMicPermission() {
  await chrome.tabs.create({ url: chrome.runtime.getURL('mic-permission.html') });
}

ui.micSwitch.addEventListener('click', async () => {
  const turningOn = ui.micSwitch.getAttribute('aria-checked') !== 'true';
  micAtStart = turningOn;
  await chrome.storage.local.set({ micAtStart });
  if (turningOn && !micPermission) {
    await openMicPermission();
    return;
  }
  render();
});

ui.micDevice.addEventListener('click', () => showSheet(ui.micSheet));
ui.micToolMenu.addEventListener('click', () => showSheet(ui.micSheet));

ui.micTool.addEventListener('click', async () => {
  ui.micTool.disabled = true;
  try {
    if (!latest.includeMic) {
      if (!micPermission) { await openMicPermission(); return; }
      say('Adding your mic');
      const result = await chrome.runtime.sendMessage({ type: 'ENABLE_MIC', deviceId: selectedMicId });
      if (!result?.ok) {
        await chrome.storage.local.set({ micPermissionGranted: false });
        await openMicPermission();
        return;
      }
      say('');
    } else if (!licensed) {
      showPro('Muting the mic mid-call needs Pro');
    } else {
      const result = await chrome.runtime.sendMessage({ type: 'SET_MIC_MUTED', muted: !latest.micMuted });
      if (!result?.ok) throw new Error(result?.error || 'Could not change the microphone.');
    }
  } catch (error) {
    say(`Microphone unavailable: ${error.message}`);
  } finally {
    ui.micTool.disabled = false;
  }
});

ui.pauseTool.addEventListener('click', async () => {
  if (!licensed) { showPro('Pause and resume need Pro'); return; }
  ui.pauseTool.disabled = true;
  const result = await chrome.runtime.sendMessage({ type: latest.paused ? 'RESUME_RECORDING' : 'PAUSE_RECORDING' })
    .catch(error => ({ ok: false, error: error.message }));
  if (!result?.ok) say(result?.error || 'Could not change the pause state.');
  ui.pauseTool.disabled = false;
});

ui.showFileButton.addEventListener('click', () => {
  const id = latest.lastSave?.downloadId;
  try {
    if (typeof id === 'number') chrome.downloads.show(id);
    else chrome.downloads.showDefaultFolder();
  } catch {
    chrome.downloads.showDefaultFolder();
  }
});

ui.newRecordingButton.addEventListener('click', setPhaseIdle);
ui.banner.addEventListener('click', event => {
  if (event.target.closest('[data-dismiss]')) setPhaseIdle();
  if (event.target.closest('[data-pro]')) showPro('Pro records without a time limit');
});

ui.proGet.addEventListener('click', () => chrome.tabs.create({ url: `${chrome.runtime.getURL('options.html')}#pro` }));
$('#settingsButton').addEventListener('click', () => chrome.runtime.openOptionsPage());
ui.scrim.addEventListener('click', closeSheet);
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeSheet));
document.addEventListener('keydown', event => { if (event.key === 'Escape') closeSheet(); });

chrome.storage.onChanged.addListener(changes => {
  if (changes[config.ai.subscriptionStorageKey] || changes[config.ai.trialStorageKey]) loadAIAccess();
  if (changes.recorderState) {
    pushLevel(changes.recorderState.newValue?.outputLevel);
    render(changes.recorderState.newValue);
  }
  if (changes.micPermissionGranted) { micPermission = Boolean(changes.micPermissionGranted.newValue); loadMicrophones(); }
  if (changes.micAtStart) { micAtStart = Boolean(changes.micAtStart.newValue); render(); }
});
MeetRecorderLicense.onLicenseChange(() => loadLicense().then(loadShortcut));
MeetRecorderSubscription.onChange(() => loadLicense().then(loadShortcut));
navigator.mediaDevices.addEventListener('devicechange', loadMicrophones);

/* ---------- AI notes button on the saved card ---------- */
const aiClient = MeetRecorderAIApi.client();
const aiButton = $('#aiButton');
const aiLabel = $('#aiLabel');
const aiSub = $('#aiSub');
let aiAccess = { active: false, trialUsed: true, status: null };

async function loadAIAccess() {
  const keys = [config.ai.subscriptionStorageKey, config.ai.trialStorageKey];
  const stored = await chrome.storage.local.get(keys);
  const status = MeetRecorderSubscription.statusOf(stored[config.ai.subscriptionStorageKey]);
  aiAccess = { active: MeetRecorderSubscription.isActive(status, Date.now()), trialUsed: Boolean(stored[config.ai.trialStorageKey]), status };
  render();
}

function hoursLabel(minutes) {
  return String(Math.round(minutes / 6) / 10);
}

function renderAIButton() {
  const show = aiClient.available() && Boolean(latest.recordingId);
  aiButton.hidden = !show;
  aiSub.hidden = !show;
  if (!show) return;
  const minutes = Math.ceil((latest.lastSave?.durationMs || 0) / 60000);
  if (aiAccess.active) {
    const cap = aiAccess.status.minutesCap || config.ai.monthlyMinutes;
    const left = Math.max(0, cap - (aiAccess.status.minutesUsed || 0));
    aiButton.className = 'ai-btn';
    aiLabel.textContent = 'AI notes';
    aiSub.textContent = `${minutes} min · ${hoursLabel(left)} of ${hoursLabel(cap)} h left this month`;
  } else if (!aiAccess.trialUsed) {
    aiButton.className = 'ai-btn trial';
    aiLabel.textContent = 'Try AI notes free';
    aiSub.textContent = `First ${config.ai.trialMinutes} min · notes and transcript`;
  } else {
    aiButton.className = 'ai-btn get';
    aiLabel.textContent = 'Get AI notes';
    aiSub.textContent = `$${config.ai.prices.monthly} a month · every Pro feature included`;
  }
}

aiButton.addEventListener('click', () => {
  const url = aiAccess.active || !aiAccess.trialUsed
    ? `notes.html?id=${encodeURIComponent(latest.recordingId)}&start=1`
    : 'options.html#ai';
  chrome.tabs.create({ url: chrome.runtime.getURL(url) });
});

async function init() {
  chrome.runtime.sendMessage({ type: 'AI_CLEANUP' }).catch(() => {});
  ui.proPrice.textContent = new Intl.NumberFormat('en-US', { style: 'currency', currency: config.currency }).format(config.price);
  const saved = await chrome.storage.local.get(['recorderState', 'micAtStart', 'micPermissionGranted', 'selectedMicId']);
  micAtStart = Boolean(saved.micAtStart);
  micPermission = Boolean(saved.micPermissionGranted);
  selectedMicId = saved.selectedMicId || 'default';
  render(saved.recorderState || {});
  await Promise.all([detectMeetTab(), loadLicense(), loadMicrophones()]);
  await loadShortcut();
  await loadAIAccess();
  requestAnimationFrame(drawWave);
}

setInterval(() => {
  if (view === 'recording' || view === 'paused') render();
}, 250);
init();
