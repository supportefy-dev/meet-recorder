'use strict';
// The offscreen AI writers and the subscription side of the Pro decision, with a fake
// AudioContext, a fake AI store and the real vendored lamejs. The service worker part checks the
// READ_STORAGE allowlist that the offscreen document reads the subscription through.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const config = require('../lib/config.js');

const DAY_MS = 86400000;
const KEY = `MRAI-${'A'.repeat(43)}`;

function loadLame() {
  const sandbox = { globalThis: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'lamejs.iife.js'), 'utf8'), sandbox);
  return sandbox.globalThis.lamejs || sandbox.lamejs;
}

function loadOffscreen({ storage = {}, stored = [] } = {}) {
  global.self = global;
  global.addEventListener = () => {};
  global.lamejs = loadLame();
  global.MeetRecorderConfig = config;
  global.MeetRecorderFilename = require('../lib/filename.js');
  global.MeetRecorderSettings = require('../lib/settings.js');
  global.MeetRecorderWav = require('../lib/wav.js');
  global.MeetRecorderLimits = require('../lib/limits.js');
  global.MeetRecorderSubscription = require('../lib/subscription.js');
  global.MeetRecorderAudioPrep = require('../lib/audio-prep.js');
  global.MeetRecorderLicense = { createLicenseChecker: () => ({ current: async () => ({ pro: false }) }) };
  global.MeetRecorderAIStore = { putPiece: async piece => { stored.push(piece); } };
  global.chrome = {
    runtime: {
      sendMessage: async message => {
        if (message.type !== 'READ_STORAGE') return { ok: true };
        const values = {};
        for (const key of [].concat(message.keys)) if (key in storage) values[key] = storage[key];
        return { ok: true, values };
      },
      onMessage: { addListener: () => {} },
    },
  };
  delete require.cache[require.resolve('../offscreen.js')];
  return require('../offscreen.js');
}

function fakeAudioContext() {
  const processors = [];
  const node = () => ({ connect: target => target, disconnect() {}, gain: { value: 1 } });
  return {
    sampleRate: 48000,
    destination: node(),
    processors,
    createGain: node,
    createScriptProcessor() {
      const processor = { ...node(), onaudioprocess: null };
      processors.push(processor);
      return processor;
    },
  };
}

function feed(processor, seconds, amplitude) {
  const size = 4096;
  const buffers = Math.round((48000 * seconds) / size);
  for (let b = 0; b < buffers; b += 1) {
    const channel = new Float32Array(size);
    for (let i = 0; i < size; i += 1) channel[i] = amplitude * Math.sin((2 * Math.PI * 440 * (b * size + i)) / 48000);
    processor.onaudioprocess?.({ inputBuffer: { numberOfChannels: 2, getChannelData: () => channel } });
  }
}

test('the Meet AI writer stores standalone 16 kHz MP3 pieces of at most 65 s with recording times', async () => {
  const stored = [];
  const offscreen = loadOffscreen({ stored });
  const context = fakeAudioContext();
  const writer = offscreen.createAIWriter(context, context.createGain(), 'rec-1', 'meet');
  feed(context.processors[0], 70, 0.3);
  assert.equal(await writer.finish(), null);
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map(piece => [piece.recordingId, piece.track, piece.index, piece.silent]), [['rec-1', 'meet', 0, false], ['rec-1', 'meet', 1, false]]);
  assert.equal(stored[0].startSec, 0);
  assert.equal(stored[0].durationSec, 65);
  assert.equal(stored[1].startSec, 65);
  assert.ok(Math.abs(stored[1].durationSec - 5) < 0.1);
  for (const piece of stored) {
    assert.equal(piece.blob.type, 'audio/mpeg');
    const bytes = new Uint8Array(await piece.blob.arrayBuffer());
    // Every piece starts with its own MP3 frame header, so each one decodes on its own.
    assert.equal(bytes[0], 0xff);
    assert.equal(bytes[1] & 0xe0, 0xe0);
  }
});

test('a silent track keeps its pieces and times but stores no audio', async () => {
  const stored = [];
  const offscreen = loadOffscreen({ stored });
  const context = fakeAudioContext();
  const writer = offscreen.createAIWriter(context, context.createGain(), 'rec-2', 'mic');
  feed(context.processors[0], 60, 0);
  await writer.finish();
  assert.ok(stored.length >= 1);
  assert.ok(stored.every(piece => piece.silent && piece.blob === null && piece.track === 'mic'));
});

test('a paused AI writer takes no audio, so piece times leave the pause out', async () => {
  const stored = [];
  const offscreen = loadOffscreen({ stored });
  const context = fakeAudioContext();
  const writer = offscreen.createAIWriter(context, context.createGain(), 'rec-3', 'meet');
  feed(context.processors[0], 10, 0.3);
  writer.setPaused(true);
  feed(context.processors[0], 30, 0.3);
  writer.setPaused(false);
  feed(context.processors[0], 10, 0.3);
  await writer.finish();
  assert.equal(stored.length, 1);
  assert.ok(Math.abs(stored[0].durationSec - 20) < 0.2, `expected about 20 s, got ${stored[0].durationSec}`);
});

test('a failed piece write is reported by finish and stops that copy', async () => {
  const offscreen = loadOffscreen();
  global.MeetRecorderAIStore = { putPiece: async () => { throw new Error('quota'); } };
  const context = fakeAudioContext();
  const writer = offscreen.createAIWriter(context, context.createGain(), 'rec-4', 'meet');
  feed(context.processors[0], 66, 0.3);
  const error = await writer.finish();
  assert.match(error.message, /quota/);
});

test('an active AI subscription opens the Pro gates without an offline key', async () => {
  const key = config.ai.subscriptionStorageKey;
  const active = { key: KEY, status: { active: true, plan: 'monthly', checkedAt: Date.now() } };
  await assert.doesNotReject(() => loadOffscreen({ storage: { [key]: active } }).pauseRecording());
  const stale = { key: KEY, status: { active: true, plan: 'monthly', checkedAt: Date.now() - 8 * DAY_MS } };
  await assert.rejects(() => loadOffscreen({ storage: { [key]: stale } }).pauseRecording(), /Recorder Pro/);
  const noKey = { status: { active: true, plan: 'monthly', checkedAt: Date.now() } };
  await assert.rejects(() => loadOffscreen({ storage: { [key]: noKey } }).pauseRecording(), /Recorder Pro/);
});

test('the service worker lets the offscreen document read the subscription, and nothing else new', async () => {
  const listeners = [];
  const local = { [config.licenseStorageKey]: 'x', [config.ai.subscriptionStorageKey]: { key: KEY }, recorderState: {}, aiInstallId: 'id' };
  const noop = { addListener: () => {} };
  global.self = global;
  global.addEventListener = () => {};
  global.importScripts = (...files) => files.forEach(file => require(path.join('..', file)));
  global.chrome = {
    runtime: { onMessage: { addListener: listener => listeners.push(listener) }, onInstalled: noop, onStartup: noop },
    commands: { onCommand: noop },
    storage: {
      onChanged: noop,
      local: { get: async keys => Object.fromEntries([].concat(keys).filter(key => key in local).map(key => [key, local[key]])) },
    },
  };
  delete require.cache[require.resolve('../service-worker.js')];
  require('../service-worker.js');
  const reply = await new Promise(resolve => {
    listeners[0]({ type: 'READ_STORAGE', keys: [config.ai.subscriptionStorageKey, 'recorderState', config.ai.installIdStorageKey] }, {}, resolve);
  });
  assert.deepEqual(Object.keys(reply.values), [config.ai.subscriptionStorageKey]);
});
