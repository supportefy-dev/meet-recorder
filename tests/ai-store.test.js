'use strict';
// The IndexedDB calls need a browser; this covers the 24 h cleanup decision they act on.
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../lib/config.js');
const store = require('../lib/ai-store.js');

const HOUR_MS = 3600000;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const DAY = config.ai.aiCopyHours * HOUR_MS;

test('a saved recording keeps its AI copy until aiCopyExpiresAt, then it expires', () => {
  const copies = [{ recordingId: 'a', createdAt: NOW - 30 * HOUR_MS }];
  assert.deepEqual(store.expiredCopyIds({ recordings: [{ id: 'a', aiCopyExpiresAt: NOW + 1 }], copies, now: NOW }), []);
  assert.deepEqual(store.expiredCopyIds({ recordings: [{ id: 'a', aiCopyExpiresAt: NOW }], copies, now: NOW }), ['a']);
});

test('a copy with no saved recording expires 24 h after its newest piece', () => {
  const copies = [
    { recordingId: 'crashed', createdAt: NOW - DAY },
    { recordingId: 'running', createdAt: NOW - 30 * HOUR_MS },
    { recordingId: 'running', createdAt: NOW - HOUR_MS },
    { recordingId: 'fresh', createdAt: NOW - DAY + 1 },
  ];
  assert.deepEqual(store.expiredCopyIds({ recordings: [], copies, now: NOW }), ['crashed']);
});

test('recordings without an AI copy are never listed, and a copy without a time counts as old', () => {
  assert.deepEqual(store.expiredCopyIds({ recordings: [{ id: 'notes-only', aiCopyExpiresAt: NOW - DAY }], copies: [], now: NOW }), []);
  assert.deepEqual(store.expiredCopyIds({ recordings: [], copies: [{ recordingId: 'x' }], now: NOW }), ['x']);
  assert.deepEqual(store.expiredCopyIds({ now: NOW }), []);
});
