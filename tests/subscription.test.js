'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../lib/config.js');
const subscription = require('../lib/subscription.js');

const DAY_MS = 86400000;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const KEY = `MRAI-${'A'.repeat(43)}`;
const activeCache = { active: true, plan: 'monthly', windowEnd: NOW + 10 * DAY_MS, minutesUsed: 0, minutesCap: 600, checkedAt: NOW };

test('an active status checked just now is active', () => {
  assert.equal(subscription.isActive(activeCache, NOW), true);
});

test('the offline grace ends exactly at 7 days after the last good check', () => {
  const graceMs = config.ai.offlineGraceDays * DAY_MS;
  assert.equal(subscription.isActive({ ...activeCache, checkedAt: NOW - graceMs }, NOW), true);
  assert.equal(subscription.isActive({ ...activeCache, checkedAt: NOW - graceMs - 1 }, NOW), false);
});

test('a check stamped in the future does not count', () => {
  assert.equal(subscription.isActive({ ...activeCache, checkedAt: NOW + 1 }, NOW), false);
});

test('inactive, missing or malformed statuses are not active', () => {
  assert.equal(subscription.isActive({ ...activeCache, active: false }, NOW), false);
  assert.equal(subscription.isActive({ ...activeCache, active: 'true' }, NOW), false);
  assert.equal(subscription.isActive({ ...activeCache, checkedAt: 'soon' }, NOW), false);
  assert.equal(subscription.isActive({ active: true }, NOW), false);
  assert.equal(subscription.isActive(null, NOW), false);
});

test('pro covers every key and subscription combination', () => {
  const lapsed = { ...activeCache, active: false };
  const stale = { ...activeCache, checkedAt: NOW - 8 * DAY_MS };
  assert.equal(subscription.pro({ pro: true }, null, NOW), true, 'offline key alone');
  assert.equal(subscription.pro({ pro: false }, activeCache, NOW), true, 'subscription alone');
  assert.equal(subscription.pro({ pro: true }, activeCache, NOW), true, 'both');
  assert.equal(subscription.pro({ pro: true }, lapsed, NOW), true, 'offline key outlives a lapsed subscription');
  assert.equal(subscription.pro({ pro: false }, lapsed, NOW), false, 'lapsed subscription, no key');
  assert.equal(subscription.pro({ pro: false }, stale, NOW), false, 'grace over, no key');
  assert.equal(subscription.pro({ pro: false }, null, NOW), false, 'neither');
  assert.equal(subscription.pro(undefined, undefined, NOW), false, 'nothing loaded');
});

test('statusOf needs a well-formed MRAI key next to the status', () => {
  assert.deepEqual(subscription.statusOf({ key: KEY, status: activeCache }), activeCache);
  assert.equal(subscription.statusOf({ status: activeCache }), null);
  assert.equal(subscription.statusOf({ key: 'MRAI-short', status: activeCache }), null);
  assert.equal(subscription.statusOf({ key: `BASH1-${'A'.repeat(43)}`, status: activeCache }), null);
  assert.equal(subscription.statusOf({ key: KEY }), null);
  assert.equal(subscription.statusOf(undefined), null);
});

test('load reads the cached status from the given store', async () => {
  const requested = [];
  const area = {
    async get(keys) {
      requested.push(keys);
      return { [config.ai.subscriptionStorageKey]: { key: KEY, status: activeCache } };
    },
  };
  assert.deepEqual(await subscription.load(area), activeCache);
  assert.deepEqual(requested, [config.ai.subscriptionStorageKey]);
  assert.equal(await subscription.load({ async get() { return {}; } }), null);
});
