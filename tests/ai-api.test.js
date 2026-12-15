'use strict';
// The Worker client with a fake fetch, a fake clock and an in-memory storage area. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../lib/config.js');
const api = require('../lib/ai-api.js');

const BASE = 'https://ai.example.test';
const KEY = `MRAI-${'A'.repeat(43)}`;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

function json(status, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(key) { return key in data ? { [key]: data[key] } : {}; },
    async set(values) { Object.assign(data, values); },
    async remove(key) { delete data[key]; },
  };
}

// replies: a list of Responses (or Errors to throw), used in order; the last one repeats.
function setup({ replies = [json(200, {})], base = BASE, storage = memoryStorage(), clock = { now: NOW } } = {}) {
  const calls = [];
  const sleeps = [];
  const fetch = async (url, init) => {
    calls.push({ url, ...init });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(url, init) : reply.clone();
  };
  const sleep = async ms => { sleeps.push(ms); clock.now += ms; };
  const client = api.createClient({ fetch, base, sleep, storage, random: () => 'uuid-1', now: () => clock.now });
  return { client, calls, sleeps, storage, clock };
}

test('without a base URL the client is unavailable and every call rejects with unavailable', async () => {
  const { client, calls } = setup({ base: '' });
  assert.equal(client.available(), false);
  await assert.rejects(() => client.status({ key: KEY }), error => error instanceof api.AIError && error.code === 'unavailable');
  await assert.rejects(() => client.createJob({ auth: { key: KEY } }), { code: 'unavailable' });
  assert.equal(calls.length, 0);
  assert.equal(setup().client.available(), true);
});

test('a key is sent as a bearer token and an install id as X-Install-Id', async () => {
  const { client, calls } = setup({ replies: [json(200, { jobId: 'j1' })] });
  assert.deepEqual(await client.createJob({ auth: { key: KEY }, recordingId: 'r1', source: 'audio', durationSec: 60, language: 'auto' }), { jobId: 'j1' });
  await client.createJob({ auth: { installId: 'install-1' }, recordingId: 'r1', source: 'captions', durationSec: 60, language: 'en' });
  assert.equal(calls[0].url, `${BASE}/v1/jobs`);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].headers['X-Install-Id'], undefined);
  assert.deepEqual(JSON.parse(calls[0].body), { recordingId: 'r1', source: 'audio', durationSec: 60, language: 'auto' });
  assert.equal(calls[1].headers['X-Install-Id'], 'install-1');
  assert.equal(calls[1].headers.Authorization, undefined);
});

test('a piece is PUT as audio/mpeg with its times as query parameters', async () => {
  const { client, calls } = setup({ replies: [json(200, { ok: true })] });
  const blob = new Blob([new Uint8Array([0xff, 0xfb])], { type: 'audio/mpeg' });
  assert.deepEqual(await client.putPiece({ auth: { key: KEY }, jobId: 'job 1', track: 'mic', index: 3, blob, startSec: 120.5, durationSec: 60 }), { ok: true });
  const url = new URL(calls[0].url);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(url.pathname, '/v1/jobs/job%201/audio/mic/3');
  assert.equal(url.searchParams.get('startSec'), '120.5');
  assert.equal(url.searchParams.get('durationSec'), '60');
  assert.equal(calls[0].headers['Content-Type'], 'audio/mpeg');
  assert.equal(calls[0].body, blob);
});

test('5xx replies are retried with exponential backoff, three tries in total', async () => {
  const { client, calls, sleeps } = setup({ replies: [json(503, {})] });
  await assert.rejects(() => client.status({ key: KEY }), error => error.code === 'server' && error.status === 503);
  assert.equal(calls.length, config.ai.requestTries);
  assert.deepEqual(sleeps, [config.ai.retryBaseMs, config.ai.retryBaseMs * 2]);
});

test('a 5xx followed by success resolves', async () => {
  const { client, calls } = setup({ replies: [json(500, {}), json(200, { active: true, plan: 'yearly', windowEnd: 5, minutesUsed: 12, minutesCap: 600 })] });
  assert.deepEqual(await client.status({ key: KEY }), { active: true, plan: 'yearly', windowEnd: 5, minutesUsed: 12, minutesCap: 600 });
  assert.equal(calls.length, 2);
});

test('network failures are retried, then reported as unavailable', async () => {
  const { client, calls } = setup({ replies: [new TypeError('Failed to fetch')] });
  await assert.rejects(() => client.portal({ key: KEY }), { code: 'unavailable', message: api.messageFor('unavailable') });
  assert.equal(calls.length, 3);
});

test('4xx replies are never retried and map to their codes', async () => {
  const cases = [
    [json(401, {}), 'unauthorized'],
    [json(403, {}), 'unauthorized'],
    [json(409, { error: 'trial_used' }), 'trial_used'],
    [json(409, { error: 'other' }), 'bad_request'],
    [json(413, {}), 'too_large'],
    [json(422, { error: 'refused' }), 'refused'],
    [json(422, {}), 'bad_request'],
    [json(429, {}), 'rate'],
    [json(400, {}), 'bad_request'],
    [new Response('not json', { status: 404 }), 'bad_request'],
  ];
  for (const [reply, code] of cases) {
    const { client, calls } = setup({ replies: [reply] });
    await assert.rejects(() => client.notes({ auth: { key: KEY }, jobId: 'j' }), error => {
      assert.equal(error.code, code, `status ${reply.status}`);
      assert.equal(error.status, reply.status);
      assert.equal(error.message, api.messageFor(code));
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('402 carries windowEnd and names the renewal day', async () => {
  const windowEnd = Date.UTC(2027, 0, 13, 12);
  const { client } = setup({ replies: [json(402, { error: 'cap', windowEnd })] });
  await assert.rejects(() => client.createJob({ auth: { key: KEY } }), error => {
    assert.equal(error.code, 'cap');
    assert.equal(error.windowEnd, windowEnd);
    assert.match(error.message, /renew on Jan 13\./);
    return true;
  });
  assert.equal(api.messageFor('cap'), 'You used all your AI notes minutes for this month.');
});

test('every message is a plain sentence without dashes', () => {
  for (const code of ['unavailable', 'unauthorized', 'cap', 'trial_used', 'rate', 'too_large', 'refused', 'server', 'bad_request']) {
    const message = api.messageFor(code, { windowEnd: '2027-01-13T00:00:00Z' });
    assert.match(message, /^[A-Z].*\.$/);
    assert.doesNotMatch(message, /[\u2013\u2014]/);
  }
});

test('a request that runs past its timeout is aborted and counts as a network failure', async () => {
  const fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  const client = api.createClient({ fetch, base: BASE, sleep: async () => {}, storage: memoryStorage(), timeouts: { ...config.ai.timeouts, standard: 5 } });
  await assert.rejects(() => client.status({ key: KEY }), { code: 'unavailable' });
});

test('claim resolves null until the key is ready, then the key', async () => {
  for (const reply of [json(404, { error: 'not_ready' }), new Response(null, { status: 204 })]) {
    assert.equal(await setup({ replies: [reply] }).client.claim({ installId: 'i1' }), null);
  }
  const { client, calls } = setup({ replies: [json(200, { key: KEY })] });
  assert.deepEqual(await client.claim({ installId: 'i 1' }), { key: KEY });
  assert.equal(new URL(calls[0].url).searchParams.get('installId'), 'i 1');
  assert.equal(calls[0].headers['X-Install-Id'], 'i 1');
});

test('config falls back to the bundled selectors on any failure and takes valid ones from the Worker', async () => {
  const defaults = { selectors: { ...config.ai.captionSelectors }, flags: {} };
  assert.deepEqual(await setup({ base: '' }).client.config(), defaults);
  assert.deepEqual(await setup({ replies: [json(500, {})] }).client.config(), defaults);
  assert.deepEqual(await setup({ replies: [new Response('<html>', { status: 200 })] }).client.config(), defaults);
  const { client } = setup({ replies: [json(200, { selectors: { region: '#captions', block: 7, extra: 'x' }, flags: { audio: true } })] });
  assert.deepEqual(await client.config(), { selectors: { ...config.ai.captionSelectors, region: '#captions' }, flags: { audio: true } });
});

test('checkout, portal, restore, getJob, translate and ask use their paths and shapes', async () => {
  const { client, calls } = setup({
    replies: [
      json(200, { url: 'https://pay.example.test/s' }),
      json(200, { url: 'https://portal.example.test' }),
      json(202, { ok: true }),
      json(200, { status: 'uploading', done: [{ track: 'meet', index: 0 }] }),
      json(200, { notes: { language: 'ar', summary: 'x', decisions: [], actionItems: [] } }),
      json(200, { answer: 'At [02:10] they agreed.', left: 29 }),
      json(200, { ok: true }),
    ],
  });
  assert.deepEqual(await client.checkout({ plan: 'yearly', installId: 'i1' }), { url: 'https://pay.example.test/s' });
  assert.deepEqual(await client.portal({ key: KEY }), { url: 'https://portal.example.test' });
  assert.deepEqual(await client.restore({ email: 'a@b.test' }), { ok: true });
  assert.deepEqual(await client.getJob({ auth: { key: KEY }, jobId: 'j1' }), { status: 'uploading', done: [{ track: 'meet', index: 0 }] });
  assert.equal((await client.translate({ key: KEY, notes: { summary: 'x' }, target: 'ar' })).notes.language, 'ar');
  assert.deepEqual(await client.ask({ key: KEY, recordingId: 'r1', transcript: [], question: 'q', history: [] }), { answer: 'At [02:10] they agreed.', left: 29 });
  assert.deepEqual(await client.putCaptions({ auth: { key: KEY }, jobId: 'j1', lines: [{ speaker: 'A', text: 'hi', startSec: 0, endSec: 1 }] }), { ok: true });
  assert.deepEqual(calls.map(call => `${call.method} ${new URL(call.url).pathname}`), [
    'POST /v1/checkout', 'POST /v1/portal', 'POST /v1/restore', 'GET /v1/jobs/j1', 'POST /v1/translate', 'POST /v1/ask', 'POST /v1/jobs/j1/captions',
  ]);
  assert.deepEqual(JSON.parse(calls[0].body), { plan: 'yearly' });
  assert.equal(calls[0].headers['X-Install-Id'], 'i1');
  assert.deepEqual(JSON.parse(calls[4].body), { notes: { summary: 'x' }, target: 'ar' });
  assert.equal(JSON.parse(calls[6].body).lines.length, 1);
});

test('installId is made once and then reused', async () => {
  const { client, storage } = setup();
  assert.equal(await client.installId(), 'uuid-1');
  assert.equal(storage.data[config.ai.installIdStorageKey], 'uuid-1');
  const again = api.createClient({ fetch: async () => json(200, {}), base: BASE, storage, random: () => 'uuid-2' });
  assert.equal(await again.installId(), 'uuid-1');
});

test('activateKey checks the key, caches it with checkedAt and returns the status', async () => {
  const { client, storage, calls } = setup({ replies: [json(200, { active: true, plan: 'monthly', windowEnd: 9, minutesUsed: 30, minutesCap: 600 })] });
  const status = await client.activateKey(`  ${KEY} `);
  assert.deepEqual(status, { active: true, plan: 'monthly', windowEnd: 9, minutesUsed: 30, minutesCap: 600, checkedAt: NOW });
  assert.deepEqual(storage.data[config.ai.subscriptionStorageKey], { key: KEY, status });
  assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
});

test('activateKey rejects a malformed key without calling the Worker, and a rejected key without caching it', async () => {
  const malformed = setup();
  await assert.rejects(() => malformed.client.activateKey('BASH1-abc'), { code: 'unauthorized' });
  assert.equal(malformed.calls.length, 0);
  const rejected = setup({ replies: [json(401, {})] });
  await assert.rejects(() => rejected.client.activateKey(KEY), { code: 'unauthorized' });
  assert.equal(rejected.storage.data[config.ai.subscriptionStorageKey], undefined);
});

test('refreshStatus rewrites the cache, keeps it when offline and marks a rejected key inactive', async () => {
  const key = config.ai.subscriptionStorageKey;
  const old = { key: KEY, status: { active: true, plan: 'monthly', windowEnd: 1, minutesUsed: 0, minutesCap: 600, checkedAt: NOW - 1000 } };

  const fresh = setup({ replies: [json(200, { active: true, plan: 'monthly', windowEnd: 2, minutesUsed: 60, minutesCap: 600 })], storage: memoryStorage({ [key]: old }) });
  assert.equal((await fresh.client.refreshStatus()).minutesUsed, 60);
  assert.equal(fresh.storage.data[key].status.checkedAt, NOW);

  const offline = setup({ replies: [new TypeError('offline')], storage: memoryStorage({ [key]: old }) });
  await assert.rejects(() => offline.client.refreshStatus(), { code: 'unavailable' });
  assert.deepEqual(offline.storage.data[key], old);

  const revoked = setup({ replies: [json(401, {})], storage: memoryStorage({ [key]: old }) });
  await assert.rejects(() => revoked.client.refreshStatus(), { code: 'unauthorized' });
  assert.equal(revoked.storage.data[key].status.active, false);
  assert.equal(revoked.storage.data[key].key, KEY);

  assert.equal(await setup().client.refreshStatus(), null);
});

test('removeKey deletes the cached subscription', async () => {
  const key = config.ai.subscriptionStorageKey;
  const { client, storage } = setup({ storage: memoryStorage({ [key]: { key: KEY, status: {} }, other: 1 }) });
  await client.removeKey();
  assert.deepEqual(storage.data, { other: 1 });
});

test('waitForClaim polls every few seconds through short outages, then activates the key', async () => {
  let claims = 0;
  const reply = url => {
    if (new URL(url).pathname === '/v1/status') return json(200, { active: true, plan: 'yearly', windowEnd: 3, minutesUsed: 0, minutesCap: 600 });
    claims += 1;
    if (claims === 1) return json(404, {});
    if (claims === 2) return json(429, {});
    return json(200, { key: KEY });
  };
  const ticks = [];
  const { client, storage, sleeps } = setup({ replies: [reply] });
  const status = await client.waitForClaim({ installId: 'i1', onTick: tick => ticks.push(tick) });
  assert.equal(status.plan, 'yearly');
  assert.equal(storage.data[config.ai.subscriptionStorageKey].key, KEY);
  assert.deepEqual(sleeps, [config.ai.claimPollMs, config.ai.claimPollMs]);
  assert.deepEqual(ticks.map(tick => tick.elapsedMs), [0, config.ai.claimPollMs]);
});

test('waitForClaim gives up after the claim window', async () => {
  const { client, calls } = setup({ replies: [json(404, {})] });
  await assert.rejects(() => client.waitForClaim({ installId: 'i1' }), { name: 'TimeoutError' });
  assert.equal(calls.length, config.ai.claimTimeoutMs / config.ai.claimPollMs);
});

test('waitForClaim stops when its signal aborts', async () => {
  const controller = new AbortController();
  const { client } = setup({ replies: [() => { controller.abort(); return json(404, {}); }] });
  await assert.rejects(() => client.waitForClaim({ installId: 'i1', signal: controller.signal }), { name: 'AbortError' });
});

test('waitForClaim passes on a rejected install id', async () => {
  const { client } = setup({ replies: [json(400, {})] });
  await assert.rejects(() => client.waitForClaim({ installId: 'i1' }), { code: 'bad_request' });
});
