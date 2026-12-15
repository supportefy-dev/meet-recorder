'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const config = require('../lib/config.js');
const prep = require('../lib/audio-prep.js');

const RATE = config.ai.pieceSampleRate;
const BUFFER = RATE / 10;

function tone(length, { rate = RATE, hz = 440, amplitude = 0.3, offset = 0 } = {}) {
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i += 1) samples[i] = amplitude * Math.sin((2 * Math.PI * hz * (i + offset)) / rate);
  return samples;
}

function cutter() {
  return prep.createPieceCutter({
    sampleRate: RATE, minSec: config.ai.pieceMinSec, maxSec: config.ai.pieceMaxSec, quietRms: config.ai.quietRms,
  });
}

// Pushes 0.1 s buffers; quietAt(second) says whether the buffer starting there is silent.
function run(seconds, quietAt = () => false) {
  const pieceCutter = cutter();
  const events = [];
  for (let tenth = 0; tenth < seconds * 10; tenth += 1) {
    const second = tenth / 10;
    events.push(...pieceCutter.push(quietAt(second) ? new Float32Array(BUFFER) : tone(BUFFER, { offset: tenth * BUFFER })));
  }
  events.push(...pieceCutter.finish());
  return events;
}

function pieces(events) {
  return events.filter(event => event.type === 'cut').map(event => event.piece);
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}, got ${actual}`);
}

test('the AI piece rate is a whole fraction of the recorder rate', () => {
  const { RECORDING_SAMPLE_RATE } = loadOffscreenRate();
  assert.equal(RECORDING_SAMPLE_RATE % config.ai.pieceSampleRate, 0);
});

test('nonstop speech is always cut at exactly 65 s', () => {
  const result = pieces(run(140));
  assert.equal(result.length, 3);
  near(result[0].durationSec, 65);
  near(result[1].startSec, 65);
  near(result[1].durationSec, 65);
  near(result[2].startSec, 130);
  near(result[2].durationSec, 10);
  assert.deepEqual(result.map(piece => piece.index), [0, 1, 2]);
});

test('a quiet buffer before 55 s does not cut, the first one after 55 s does', () => {
  const quiet = second => Math.abs(second - 30) < 1e-6 || Math.abs(second - 57) < 1e-6 || Math.abs(second - 60) < 1e-6;
  const result = pieces(run(70, quiet));
  near(result[0].durationSec, 57.1);
  near(result[1].startSec, 57.1);
});

test('a quiet buffer ending exactly at 55 s cuts there, one ending at 54.9 s does not', () => {
  near(pieces(run(60, second => Math.abs(second - 54.9) < 1e-6))[0].durationSec, 55);
  near(pieces(run(70, second => Math.abs(second - 54.8) < 1e-6))[0].durationSec, 65);
});

test('the 65 s cut splits a buffer exactly and loses no samples', () => {
  const pieceCutter = cutter();
  const size = 4097;
  const total = size * 600;
  const events = [];
  for (let offset = 0; offset < total; offset += size) events.push(...pieceCutter.push(tone(size, { offset })));
  events.push(...pieceCutter.finish());
  const dataLength = events.filter(event => event.type === 'data').reduce((sum, event) => sum + event.samples.length, 0);
  assert.equal(dataLength, total);
  const result = pieces(events);
  result.slice(0, -1).forEach(piece => near(piece.durationSec, 65));
  near(result.reduce((sum, piece) => sum + piece.durationSec, 0), total / RATE);
  let samplesInPiece = 0;
  for (const event of events) {
    if (event.type === 'data') samplesInPiece += event.samples.length;
    else { near(samplesInPiece / RATE, event.piece.durationSec); samplesInPiece = 0; }
  }
});

test('a piece of nothing but quiet buffers is silent, any sound makes it not silent', () => {
  const allQuiet = pieces(run(120, () => true));
  assert.ok(allQuiet.every(piece => piece.silent));
  near(allQuiet[0].durationSec, 55);
  const oneBlip = pieces(run(60, second => Math.abs(second - 20) > 1e-6));
  assert.equal(oneBlip[0].silent, false);
});

test('piece times are recording time: a pause (no buffers pushed) leaves no hole', () => {
  const pieceCutter = cutter();
  const events = [];
  for (let tenth = 0; tenth < 300; tenth += 1) events.push(...pieceCutter.push(tone(BUFFER)));
  // Paused here for any length of wall-clock time: the writer pushes nothing.
  for (let tenth = 0; tenth < 500; tenth += 1) events.push(...pieceCutter.push(tone(BUFFER)));
  events.push(...pieceCutter.finish());
  const result = pieces(events);
  near(result[0].startSec, 0);
  near(result[0].durationSec, 65);
  near(result[1].startSec, 65);
  near(result[1].durationSec, 15);
});

test('finish emits the last short piece, and nothing when no audio arrived', () => {
  const result = pieces(run(3));
  assert.equal(result.length, 1);
  near(result[0].durationSec, 3);
  assert.deepEqual(cutter().finish(), []);
});

test('downmix averages the two channels and copies mono through', () => {
  assert.deepEqual([...prep.downmix(Float32Array.of(1, 0.5), Float32Array.of(0, 0.5))], [0.5, 0.5]);
  const left = Float32Array.of(0.25, -0.25);
  assert.deepEqual([...prep.downmix(left, left)], [0.25, -0.25]);
  assert.deepEqual([...prep.downmix(left)], [0.25, -0.25]);
});

test('the downsampler refuses a non-whole ratio', () => {
  assert.throws(() => prep.createDownsampler(44100, 16000), /whole sample rate ratio/);
});

test('the downsampler makes exactly a third of the samples, the same in chunks or at once', () => {
  const input = tone(48000 * 2, { rate: 48000, hz: 1000 });
  const whole = prep.createDownsampler(48000, 16000).push(input);
  const chunked = prep.createDownsampler(48000, 16000);
  const parts = [];
  for (let i = 0; i < input.length; i += 4096) parts.push(...chunked.push(input.subarray(i, i + 4096)));
  assert.equal(whole.length, 32000);
  assert.equal(parts.length, 32000);
  parts.forEach((value, i) => assert.ok(Math.abs(value - whole[i]) < 1e-6));
});

test('the downsampler keeps speech frequencies and filters out what would alias', () => {
  const settle = 64;
  const keep = prep.createDownsampler(48000, 16000).push(tone(48000, { rate: 48000, hz: 1000, amplitude: 1 })).subarray(settle);
  const alias = prep.createDownsampler(48000, 16000).push(tone(48000, { rate: 48000, hz: 12000, amplitude: 1 })).subarray(settle);
  const dc = prep.createDownsampler(48000, 16000).push(new Float32Array(4800).fill(0.5)).subarray(settle);
  assert.ok(Math.abs(prep.rms(keep) - Math.SQRT1_2) < 0.02, `1 kHz rms ${prep.rms(keep)}`);
  assert.ok(prep.rms(alias) < 0.05, `12 kHz leaked through at rms ${prep.rms(alias)}`);
  dc.forEach(value => assert.ok(Math.abs(value - 0.5) < 1e-6));
});

function loadOffscreenRate() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'offscreen.js'), 'utf8');
  return { RECORDING_SAMPLE_RATE: Number(source.match(/const RECORDING_SAMPLE_RATE = (\d+);/)[1]) };
}

function loadLame() {
  const sandbox = { globalThis: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'lamejs.iife.js'), 'utf8'), sandbox);
  return sandbox.globalThis.lamejs || sandbox.lamejs;
}

function toInt16(samples) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) pcm[i] = Math.round(Math.max(-1, Math.min(1, samples[i])) * 0x7fff);
  return pcm;
}

// 48 kHz tone, one second of exact silence, tone again (the same shape as mp3-sample-rate.test.js).
function toneGapTone48k() {
  const total = 48000 * 4;
  const samples = tone(total, { rate: 48000, amplitude: 0.36 });
  samples.fill(0, 48000, 96000);
  return samples;
}

function encodeMono(lamejs, samples, sampleRate) {
  const encoder = new lamejs.Mp3Encoder(1, sampleRate, config.ai.pieceBitrate);
  const chunks = [];
  for (let i = 0; i < samples.length; i += 1365) {
    const out = encoder.encodeBuffer(toInt16(samples.subarray(i, i + 1365)));
    if (out.length) chunks.push(Uint8Array.from(out, byte => byte & 0xff));
  }
  chunks.push(Uint8Array.from(encoder.flush(), byte => byte & 0xff));
  return Buffer.concat(chunks);
}

// Same decoder-free check as mp3-sample-rate.test.js: silent MP3 frames are mostly zero bytes.
function tailNonZeroRatio(bytes) {
  const tail = bytes.subarray(Math.floor(bytes.length * 0.8));
  let nonZero = 0;
  for (const byte of tail) if (byte !== 0) nonZero += 1;
  return nonZero / tail.length;
}

test('an AI piece (48 kHz decimated to 16 kHz, mono 32 kbps) keeps the audio', () => {
  const lamejs = loadLame();
  const downsampler = prep.createDownsampler(48000, config.ai.pieceSampleRate);
  const input = toneGapTone48k();
  const parts = [];
  for (let i = 0; i < input.length; i += 4096) parts.push(downsampler.push(prep.downmix(input.subarray(i, i + 4096))));
  const decimated = Float32Array.from(parts.flatMap(part => [...part]));
  const ratio = tailNonZeroRatio(encodeMono(lamejs, decimated, config.ai.pieceSampleRate));
  assert.ok(ratio > 0.3, `the AI piece lost its audio (tail non-zero ratio ${ratio.toFixed(3)})`);
});

test('the lamejs bug the decimation avoids still reproduces at 48 kHz in, mono 32 kbps out', () => {
  // If this starts failing, lamejs was fixed upstream and the decimation is no longer load-bearing.
  const ratio = tailNonZeroRatio(encodeMono(loadLame(), toneGapTone48k(), 48000));
  assert.ok(ratio < 0.2, `expected a silent tail at 48 kHz / 32 kbps mono, got ratio ${ratio.toFixed(3)}`);
});
