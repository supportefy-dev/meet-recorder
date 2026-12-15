'use strict';
// Regression: the vendored lamejs encoder goes silent within about half a second at 44.1 kHz in /
// 64 kbps out (the free tier's quality; lamejs resamples that to 24 kHz). Any Chrome whose audio
// output device runs at 44.1 kHz saved free MP3s that were silent after the first moment. At
// 48 kHz every quality is clean, so the recorder runs its AudioContext at a fixed 48 kHz whatever
// the device uses; these tests pin that rate and prove lamejs keeps the audio at it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadLame() {
  const sandbox = { globalThis: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'lamejs.iife.js'), 'utf8'), sandbox);
  return sandbox.globalThis.lamejs || sandbox.lamejs;
}

function loadOffscreen() {
  global.self = global;
  global.addEventListener = () => {};
  global.MeetRecorderConfig = require('../lib/config.js');
  global.MeetRecorderFilename = require('../lib/filename.js');
  global.MeetRecorderSettings = require('../lib/settings.js');
  global.MeetRecorderWav = require('../lib/wav.js');
  global.MeetRecorderLimits = require('../lib/limits.js');
  global.MeetRecorderSubscription = require('../lib/subscription.js');
  global.MeetRecorderLicense = { createLicenseChecker: () => ({ current: async () => ({ pro: false }) }) };
  global.chrome = { runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener: () => {} } } };
  delete require.cache[require.resolve('../offscreen.js')];
  return require('../offscreen.js');
}

// Tone, then one second of exact silence, then tone again. Returns the encoded MP3 bytes
// split at the silence so each half can be checked.
function encodeToneGapTone(lamejs, sampleRate, kbps) {
  const total = sampleRate * 4;
  const pcm = new Int16Array(total);
  for (let i = 0; i < total; i += 1) {
    const silent = i >= sampleRate && i < sampleRate * 2;
    pcm[i] = silent ? 0 : Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
  }
  const encoder = new lamejs.Mp3Encoder(2, sampleRate, kbps);
  const chunks = [];
  for (let i = 0; i < total; i += 4096) {
    const block = pcm.subarray(i, i + 4096);
    const out = encoder.encodeBuffer(block, block);
    if (out.length) chunks.push(Int8Array.from(out));
  }
  chunks.push(Int8Array.from(encoder.flush()));
  const bytes = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) { bytes.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length), offset); offset += chunk.length; }
  return bytes;
}

// The audio after the gap lives in the last fifth of the stream. Silent MP3 frames are mostly
// zero bytes; tone frames are not. Measured: healthy encodes sit at 0.65-0.88 non-zero, the
// broken 44.1 kHz / 64 kbps encode at about 0.10. A cheap check that needs no MP3 decoder.
function tailNonZeroRatio(bytes) {
  const tail = bytes.subarray(Math.floor(bytes.length * 0.8));
  let nonZero = 0;
  for (const b of tail) if (b !== 0) nonZero += 1;
  return nonZero / tail.length;
}

test('the recorder pins its AudioContext to 48 kHz', () => {
  const offscreen = loadOffscreen();
  assert.equal(offscreen.RECORDING_SAMPLE_RATE, 48000);
  const source = fs.readFileSync(path.join(__dirname, '..', 'offscreen.js'), 'utf8');
  assert.match(source, /new AudioContext\(\{\s*sampleRate:\s*RECORDING_SAMPLE_RATE\s*\}\)/);
  assert.doesNotMatch(source, /new AudioContext\(\)/);
});

test('lamejs keeps audio after a silence gap at the pinned rate, for every MP3 quality', () => {
  const lamejs = loadLame();
  const { RECORDING_SAMPLE_RATE } = loadOffscreen();
  for (const kbps of [64, 128, 192]) {
    const ratio = tailNonZeroRatio(encodeToneGapTone(lamejs, RECORDING_SAMPLE_RATE, kbps));
    assert.ok(ratio > 0.3, `${kbps} kbps lost the audio after the gap (tail non-zero ratio ${ratio.toFixed(3)})`);
  }
});

test('the 44.1 kHz / 64 kbps lamejs bug this guards against still reproduces', () => {
  // If this starts failing, lamejs was fixed upstream and the pin is no longer load-bearing.
  const ratio = tailNonZeroRatio(encodeToneGapTone(loadLame(), 44100, 64));
  assert.ok(ratio < 0.2, `expected a silent tail at 44.1 kHz / 64 kbps, got ratio ${ratio.toFixed(3)}`);
});
