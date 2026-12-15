'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const format = require('../lib/format.js');

test('clock shows minutes and seconds under an hour, hours after', () => {
  assert.equal(format.clock(0), '00:00');
  assert.equal(format.clock(5.9), '00:05');
  assert.equal(format.clock(59 * 60 + 59), '59:59');
  assert.equal(format.clock(3600), '1:00:00');
  assert.equal(format.clock(3600 * 2 + 61), '2:01:01');
  assert.equal(format.clock(-4), '00:00');
  assert.equal(format.clock(Number.NaN), '00:00');
});

test('elapsedSeconds excludes paused time and freezes while paused', () => {
  const state = { recording: true, startedAt: 1000, pausedAccumMs: 2000, paused: false };
  assert.equal(format.elapsedSeconds(state, 13000), 10);
  assert.equal(format.elapsedSeconds({ ...state, paused: true, pausedSince: 8000 }, 99000), 5);
  assert.equal(format.elapsedSeconds({ recording: false }, 99000), 0);
});

test('bytes reads as KB below a megabyte and never shows 0.0 MB', () => {
  assert.equal(format.bytes(0), '0 KB');
  assert.equal(format.bytes(300), '1 KB');
  assert.equal(format.bytes(40 * 1024), '40 KB');
  assert.equal(format.bytes(2.84 * 1024 * 1024), '2.8 MB');
  assert.equal(format.bytes(1.5 * 1024 * 1024 * 1024), '1.5 GB');
});

test('baseName drops the Downloads subfolder from a saved path', () => {
  assert.equal(format.baseName('Meet Recordings/weekly-sync.mp3'), 'weekly-sync.mp3');
  assert.equal(format.baseName('C:\\Users\\me\\Downloads\\a.webm'), 'a.webm');
  assert.equal(format.baseName('plain.wav'), 'plain.wav');
  assert.equal(format.baseName(''), '');
});

test('freeProgress fills toward the free cap and warns at the first warning minute', () => {
  const config = { freeLimits: { maxMinutes: 40, warnMinutes: [35, 39] } };
  const start = format.freeProgress(0, config);
  assert.equal(start.ratio, 0);
  assert.equal(start.leftLabel, '40:00 left');
  assert.equal(start.warn, false);
  const late = format.freeProgress(35 * 60, config);
  assert.equal(late.warn, true);
  assert.equal(late.leftLabel, '5:00 left');
  const over = format.freeProgress(41 * 60, config);
  assert.equal(over.ratio, 1);
  assert.equal(over.leftLabel, '0:00 left');
});
