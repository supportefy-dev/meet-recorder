'use strict';
// The DOM-free parts of the captions reader, and the service worker side that turns its
// messages into the captions record: recording time, pauses, visibility and the final fold.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const config = require('../lib/config.js');
const reader = require('../captions-content.js');

test('the tagger gives each block element one stable id', () => {
  const tagger = reader.createBlockTagger('t-');
  const a = {};
  const b = {};
  assert.equal(tagger.idFor(a), 't-0');
  assert.equal(tagger.idFor(b), 't-1');
  assert.equal(tagger.idFor(a), 't-0');
});

test('the differ reports only blocks whose speaker or text changed, with whitespace cleaned', () => {
  const differ = reader.createDiffer();
  assert.deepEqual(differ.changes([{ id: 'a', speaker: ' Lina ', text: 'Hello  there' }, { id: 'b', speaker: 'Omar', text: '' }]), [
    { id: 'a', speaker: 'Lina', text: 'Hello there' },
  ]);
  assert.deepEqual(differ.changes([{ id: 'a', speaker: 'Lina', text: 'Hello there' }]), []);
  assert.deepEqual(differ.changes([{ id: 'a', speaker: 'Lina', text: 'Hello there, all' }, { id: 'b', speaker: 'Omar', text: 'Hi' }]), [
    { id: 'a', speaker: 'Lina', text: 'Hello there, all' },
    { id: 'b', speaker: 'Omar', text: 'Hi' },
  ]);
});

function fakeTimers() {
  const timers = { now: 0, pending: [] };
  timers.setTimer = (fn, ms) => { const timer = { fn, at: timers.now + ms }; timers.pending.push(timer); return timer; };
  timers.clearTimer = timer => { timers.pending = timers.pending.filter(item => item !== timer); };
  timers.advance = ms => {
    timers.now += ms;
    for (const timer of timers.pending.filter(item => item.at <= timers.now)) {
      timers.clearTimer(timer);
      timer.fn();
    }
  };
  return timers;
}

test('the batcher sends at most once per interval, newest text per block', () => {
  const timers = fakeTimers();
  const sent = [];
  const batcher = reader.createBatcher({ intervalMs: 500, send: updates => sent.push(updates), now: () => timers.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  batcher.push([{ id: 'a', speaker: 'L', text: 'He' }]);
  batcher.push([{ id: 'a', speaker: 'L', text: 'Hello' }, { id: 'b', speaker: 'O', text: 'Hi' }]);
  assert.equal(sent.length, 0);
  timers.advance(0);
  assert.deepEqual(sent, [[{ id: 'a', speaker: 'L', text: 'Hello' }, { id: 'b', speaker: 'O', text: 'Hi' }]]);
  batcher.push([{ id: 'a', speaker: 'L', text: 'Hello all' }]);
  timers.advance(499);
  assert.equal(sent.length, 1);
  timers.advance(1);
  assert.equal(sent.length, 2);
  batcher.push([]);
  batcher.push([{ id: 'c', speaker: 'X', text: 'Last' }]);
  batcher.flush();
  assert.deepEqual(sent[2], [{ id: 'c', speaker: 'X', text: 'Last' }]);
  assert.equal(timers.pending.length, 0);
});

// The service worker with fake chrome APIs. Returns the message listener and what it did.
function loadServiceWorker({ aiCaptions = true, granted = true, recording = { id: 'rec-1', durationSec: 100 } } = {}) {
  const listeners = [];
  const noop = { addListener: () => {} };
  const local = { recordingSettings: { aiCaptions } };
  const session = {};
  const sentToTabs = [];
  const injected = [];
  const opened = [];
  const putCaptions = [];
  global.self = global;
  global.addEventListener = () => {};
  global.importScripts = (...files) => files.forEach(file => require(path.join('..', file)));
  const area = data => ({
    get: async keys => Object.fromEntries([].concat(keys).filter(key => key in data).map(key => [key, data[key]])),
    set: async values => { Object.assign(data, structuredClone(values)); },
    remove: async key => { delete data[key]; },
  });
  global.chrome = {
    runtime: { onMessage: { addListener: listener => listeners.push(listener) }, onInstalled: noop, onStartup: noop, getURL: file => `chrome-extension://id/${file}` },
    commands: { onCommand: noop },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
    permissions: { contains: async ({ origins }) => granted && origins[0] === 'https://meet.google.com/*' },
    scripting: { executeScript: async details => { injected.push(details); return []; } },
    tabs: {
      sendMessage: async (tabId, message) => { sentToTabs.push([tabId, message]); },
      create: async details => { opened.push(details.url); return { id: 99 }; },
    },
    storage: { onChanged: noop, local: area(local), session: area(session) },
  };
  delete require.cache[require.resolve('../service-worker.js')];
  require('../service-worker.js');
  global.MeetRecorderAIStore = {
    ...global.MeetRecorderAIStore,
    cleanup: async () => [],
    getRecording: async id => (recording && id === recording.id ? recording : undefined),
    putCaptions: async record => { putCaptions.push(record); },
  };
  const send = (message, sender = {}) => new Promise(resolve => {
    const async = listeners[0](message, sender, resolve);
    if (!async) resolve(undefined);
  });
  // Lets the fire-and-forget captions work finish.
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  return { send, settle, local, session, sentToTabs, injected, opened, putCaptions };
}

const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);

async function startRecording(sw, { tabId = 7, startedAt = T0 } = {}) {
  sw.local.recorderState = { recording: true, phase: 'starting', tabId, recordingId: null };
  await sw.send({ type: 'RECORDER_STATE', state: { recording: true, phase: 'recording', recordingId: 'rec-1', startedAt, paused: false, pausedAccumMs: 0 } });
  await sw.settle();
}

// Delivers one message as if it arrived at wall time ms, and lets its work finish.
async function at(ms, fn) {
  const realNow = Date.now;
  Date.now = () => ms;
  try { await fn(); } finally { Date.now = realNow; }
  await new Promise(resolve => setTimeout(resolve, 20));
}

test('the service worker injects the reader at start and sends it the selectors', async () => {
  const sw = loadServiceWorker();
  await startRecording(sw);
  assert.deepEqual(sw.injected, [{ target: { tabId: 7 }, files: ['captions-content.js'] }]);
  assert.deepEqual(sw.sentToTabs, [[7, { type: 'AI_CAPTIONS_START', selectors: { ...config.ai.captionSelectors }, batchMs: config.ai.captionsBatchMs }]]);
  assert.equal(sw.session[config.ai.captionsSessionKey].recordingId, 'rec-1');
});

test('the reader is not injected when the switch is off or Meet access is not granted', async () => {
  for (const options of [{ aiCaptions: false }, { granted: false }]) {
    const sw = loadServiceWorker(options);
    await startRecording(sw);
    assert.deepEqual(sw.injected, []);
    assert.deepEqual(sw.sentToTabs, []);
    assert.equal(sw.session[config.ai.captionsSessionKey], undefined);
  }
});

test('captions get recording times without pauses and are folded and stored with their coverage at save', async () => {
  const sw = loadServiceWorker();
  await startRecording(sw);
  const tab = { tab: { id: 7 } };
  await at(T0, () => sw.send({ type: 'AI_CAPTIONS_VISIBLE', visible: true }, tab));
  await at(T0 + 10000, () => sw.send({ type: 'AI_CAPTIONS', updates: [{ id: 'x1', speaker: 'Lina', text: 'Good morning' }] }, tab));
  await at(T0 + 12000, () => sw.send({ type: 'AI_CAPTIONS', updates: [{ id: 'x1', speaker: 'Lina', text: 'Good morning everyone' }] }, tab));
  // A message from another tab is ignored.
  await at(T0 + 13000, () => sw.send({ type: 'AI_CAPTIONS', updates: [{ id: 'z', speaker: 'Spy', text: 'Nope' }] }, { tab: { id: 8 } }));
  // Paused from 20 s to 50 s of wall time: updates are ignored and the clock stands still.
  Object.assign(sw.local.recorderState, { paused: true, pausedSince: T0 + 20000 });
  await at(T0 + 30000, () => sw.send({ type: 'AI_CAPTIONS', updates: [{ id: 'x2', speaker: 'Omar', text: 'During the pause' }] }, tab));
  Object.assign(sw.local.recorderState, { paused: false, pausedSince: null, pausedAccumMs: 30000 });
  await at(T0 + 60000, () => sw.send({ type: 'AI_CAPTIONS', updates: [{ id: 'x3', speaker: 'Omar', text: 'Thanks Lina' }] }, tab));
  await at(T0 + 80000, () => sw.send({ type: 'AI_CAPTIONS_VISIBLE', visible: false }, tab));
  await sw.settle();

  await sw.send({ type: 'RECORDER_STATE', state: { phase: 'saving' } });
  await sw.settle();
  assert.deepEqual(sw.sentToTabs.at(-1), [7, { type: 'AI_CAPTIONS_STOP' }]);
  await sw.send({ type: 'RECORDER_STATE', state: { recording: false, phase: 'saved' } });
  await sw.settle();

  assert.equal(sw.putCaptions.length, 1);
  const record = sw.putCaptions[0];
  assert.equal(record.recordingId, 'rec-1');
  assert.deepEqual(record.lines, [
    { speaker: 'Lina', text: 'Good morning everyone', startSec: 10, endSec: 12 },
    { speaker: 'Omar', text: 'Thanks Lina', startSec: 30, endSec: 30 },
  ]);
  // Visible from 0 s to 50 s of recorded time, out of 100 s.
  assert.equal(record.coverage, 0.5);
  assert.equal(sw.session[config.ai.captionsSessionKey], undefined);
});

test('a failed recording drops its captions', async () => {
  const sw = loadServiceWorker();
  await startRecording(sw);
  await sw.send({ type: 'AI_CAPTIONS', updates: [{ id: 'x1', speaker: 'Lina', text: 'Hi' }] }, { tab: { id: 7 } });
  await sw.send({ type: 'RECORDER_STATE', state: { recording: false, phase: 'error', message: 'Recording failed.' } });
  await sw.settle();
  assert.deepEqual(sw.putCaptions, []);
  assert.equal(sw.session[config.ai.captionsSessionKey], undefined);
});

test('AI_OPEN_NOTES opens the notes page for that recording', async () => {
  const sw = loadServiceWorker();
  assert.deepEqual(await sw.send({ type: 'AI_OPEN_NOTES', recordingId: 'rec 1' }), { ok: true });
  assert.deepEqual(sw.opened, ['chrome-extension://id/notes.html?id=rec%201']);
});
