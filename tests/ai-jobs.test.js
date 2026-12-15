'use strict';
// The notes job runner with a fake client and a fake store.
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../lib/config.js');
const { AIError } = require('../lib/ai-api.js');
const jobs = require('../lib/ai-jobs.js');

const AUTH = { key: `MRAI-${'A'.repeat(43)}` };
const NOTES = { language: 'en', summary: 'Shipped.', decisions: ['Ship it'], actionItems: [] };
const TRANSCRIPT = [{ speaker: 'You', startSec: 0, endSec: 4, text: 'Hello' }];

function piece(track, index, { silent = false, startSec = index * 60 } = {}) {
  return { recordingId: 'r1', track, index, startSec, durationSec: 60, silent, blob: silent ? null : new Blob(['x']) };
}

function fakeStore({ recording = { id: 'r1', durationSec: 300, job: null }, pieces = [], captions = null } = {}) {
  const store = {
    recording: { ...recording },
    pieces,
    captions,
    updates: [],
    deleted: [],
    async getRecording(id) { return id === store.recording?.id ? { ...store.recording } : undefined; },
    async getPieces() { return store.pieces; },
    async getCaptions() { return store.captions; },
    async updateRecording(id, patch) { store.updates.push(patch); store.recording = { ...store.recording, ...patch, id }; return { ...store.recording }; },
    async deleteAICopy(id) { store.deleted.push(id); store.pieces = []; store.captions = null; },
  };
  return store;
}

function fakeClient({ failPiece = () => null, done = [], status = 'uploading' } = {}) {
  const calls = [];
  return {
    calls,
    async createJob(args) { calls.push(['createJob', args]); return { jobId: 'job-1' }; },
    async getJob(args) { calls.push(['getJob', args]); return { status, done }; },
    async putPiece(args) {
      calls.push(['putPiece', `${args.track}:${args.index}`]);
      const error = failPiece(args);
      if (error) throw error;
      return { ok: true };
    },
    async putCaptions(args) { calls.push(['putCaptions', args]); return { ok: true }; },
    async notes(args) { calls.push(['notes', args]); return { transcript: TRANSCRIPT, notes: NOTES }; },
  };
}

const sleep = async () => {};

test('pickSource uses captions only when enabled, present and on screen long enough', () => {
  const good = { lines: [{ text: 'hi' }], coverage: config.ai.captionsCoverage };
  assert.equal(jobs.pickSource({ captions: good, captionsEnabled: true }), 'captions');
  assert.equal(jobs.pickSource({ captions: good, captionsEnabled: false }), 'audio');
  assert.equal(jobs.pickSource({ captions: { ...good, coverage: config.ai.captionsCoverage - 0.01 }, captionsEnabled: true }), 'audio');
  assert.equal(jobs.pickSource({ captions: { ...good, lines: [] }, captionsEnabled: true }), 'audio');
  assert.equal(jobs.pickSource({ captions: null, captionsEnabled: true }), 'audio');
  assert.equal(jobs.pickSource(), 'audio');
});

test('uploadable drops silent, empty and done pieces and sorts by time, then track', () => {
  const pieces = [piece('mic', 1), piece('meet', 1), piece('meet', 0), piece('mic', 0, { silent: true }), { ...piece('meet', 2), blob: null }, piece('mic', 2)];
  const result = jobs.uploadable(pieces, [{ track: 'mic', index: 2 }]);
  assert.deepEqual(result.map(p => `${p.track}:${p.index}`), ['meet:0', 'meet:1', 'mic:1']);
});

test('an audio run uploads every piece with sound, saves the notes and deletes the AI copy', async () => {
  const store = fakeStore({ pieces: [piece('meet', 0), piece('mic', 0, { silent: true }), piece('meet', 1), piece('mic', 1)] });
  const client = fakeClient();
  const events = [];
  const saved = await jobs.run({ recordingId: 'r1', client, store, auth: AUTH, language: 'auto', captionsEnabled: false, onProgress: e => events.push(e), sleep, now: () => 42 });
  assert.deepEqual(client.calls[0], ['createJob', { auth: AUTH, recordingId: 'r1', source: 'audio', durationSec: 300, language: 'auto' }]);
  assert.deepEqual(client.calls.filter(c => c[0] === 'putPiece').map(c => c[1]), ['meet:0', 'meet:1', 'mic:1']);
  assert.deepEqual(store.updates[0], { job: { jobId: 'job-1', source: 'audio' } });
  assert.deepEqual(store.updates[1], { transcript: TRANSCRIPT, notes: NOTES, job: null, notesAt: 42 });
  assert.deepEqual(store.deleted, ['r1']);
  assert.equal(saved.notes, NOTES);
  assert.deepEqual(events, [
    { stage: 'prepare' },
    { stage: 'upload', source: 'audio', done: 1, total: 3, skipped: 1 },
    { stage: 'upload', source: 'audio', done: 2, total: 3, skipped: 1 },
    { stage: 'upload', source: 'audio', done: 3, total: 3, skipped: 1 },
    { stage: 'notes' },
    { stage: 'done', recording: saved },
  ]);
});

test('a captions run sends the lines once and no audio', async () => {
  const lines = [{ speaker: 'Lina', text: 'Hi', startSec: 1, endSec: 2 }];
  const store = fakeStore({ pieces: [piece('meet', 0)], captions: { recordingId: 'r1', lines, coverage: 0.95 } });
  const client = fakeClient();
  const events = [];
  await jobs.run({ recordingId: 'r1', client, store, auth: AUTH, language: 'en', captionsEnabled: true, onProgress: e => events.push(e), sleep });
  assert.equal(client.calls[0][1].source, 'captions');
  assert.deepEqual(client.calls.map(c => c[0]), ['createJob', 'putCaptions', 'notes']);
  assert.deepEqual(client.calls[1][1].lines, lines);
  assert.deepEqual(events[1], { stage: 'upload', source: 'captions', done: 1, total: 1, skipped: 0 });
});

test('a saved job resumes: done pieces are not sent again and no new job is made', async () => {
  const store = fakeStore({ recording: { id: 'r1', durationSec: 180, job: { jobId: 'job-9', source: 'audio' } }, pieces: [piece('meet', 0), piece('meet', 1), piece('meet', 2)] });
  const client = fakeClient({ done: [{ track: 'meet', index: 0 }, { track: 'meet', index: 1 }] });
  const events = [];
  await jobs.run({ recordingId: 'r1', client, store, auth: AUTH, onProgress: e => events.push(e), sleep });
  assert.deepEqual(client.calls.map(c => c[0]), ['getJob', 'putPiece', 'notes']);
  assert.equal(client.calls[0][1].jobId, 'job-9');
  assert.deepEqual(events[1], { stage: 'upload', source: 'audio', done: 3, total: 3, skipped: 0 });
});

test('a job the Worker no longer has, or failed, is replaced by a new one', async () => {
  for (const client of [
    Object.assign(fakeClient(), { async getJob() { throw new AIError('bad_request', { status: 404 }); } }),
    fakeClient({ status: 'failed' }),
  ]) {
    const store = fakeStore({ recording: { id: 'r1', durationSec: 60, job: { jobId: 'old', source: 'audio' } }, pieces: [piece('meet', 0)] });
    await jobs.run({ recordingId: 'r1', client, store, auth: AUTH, sleep });
    assert.ok(client.calls.some(c => c[0] === 'createJob'));
    assert.deepEqual(store.updates[0], { job: { jobId: 'job-1', source: 'audio' } });
  }
});

test('a failing piece is tried three times with backoff, then skipped', async () => {
  const pieces = Array.from({ length: 10 }, (_, i) => piece('meet', i));
  const store = fakeStore({ pieces });
  const client = fakeClient({ failPiece: args => (args.index === 4 ? new AIError('server', { status: 500 }) : null) });
  const waits = [];
  const events = [];
  await jobs.run({ recordingId: 'r1', client, store, auth: AUTH, onProgress: e => events.push(e), sleep: async ms => waits.push(ms) });
  assert.equal(client.calls.filter(c => c[1] === 'meet:4').length, config.ai.pieceTries);
  assert.deepEqual(waits, [config.ai.retryBaseMs, config.ai.retryBaseMs * 2]);
  assert.deepEqual(events.at(-3), { stage: 'upload', source: 'audio', done: 9, total: 10, skipped: 0 });
  assert.deepEqual(store.deleted, ['r1']);
});

test('the run fails once more than 20% of the pieces were skipped, and keeps the job', async () => {
  const pieces = Array.from({ length: 10 }, (_, i) => piece('meet', i));
  const store = fakeStore({ pieces });
  const client = fakeClient({ failPiece: args => (args.index < 3 ? new AIError('unavailable') : null) });
  await assert.rejects(
    () => jobs.run({ recordingId: 'r1', client, store, auth: AUTH, sleep }),
    error => error instanceof AIError && error.code === 'unavailable',
  );
  assert.equal(store.recording.job.jobId, 'job-1');
  assert.deepEqual(store.deleted, []);
  assert.ok(!client.calls.some(c => c[0] === 'notes'));
});

test('two of ten pieces skipped (20%) still makes notes', async () => {
  const pieces = Array.from({ length: 10 }, (_, i) => piece('meet', i));
  const client = fakeClient({ failPiece: args => (args.index < 2 ? new AIError('too_large', { status: 413 }) : null) });
  await jobs.run({ recordingId: 'r1', client, store: fakeStore({ pieces }), auth: AUTH, sleep });
  // too_large does not change on a retry, so it is tried once.
  assert.equal(client.calls.filter(c => c[1] === 'meet:0').length, 1);
  assert.ok(client.calls.some(c => c[0] === 'notes'));
});

test('client errors about the whole job pass through unchanged', async () => {
  const cap = new AIError('cap', { status: 402, windowEnd: 123 });
  const client = fakeClient({ failPiece: () => cap });
  await assert.rejects(() => jobs.run({ recordingId: 'r1', client, store: fakeStore({ pieces: [piece('meet', 0)] }), auth: AUTH, sleep }), error => error === cap);
  assert.equal(client.calls.filter(c => c[0] === 'putPiece').length, 1);
  const trial = new AIError('trial_used', { status: 409 });
  const refusing = Object.assign(fakeClient(), { async createJob() { throw trial; } });
  await assert.rejects(() => jobs.run({ recordingId: 'r1', client: refusing, store: fakeStore({ pieces: [piece('meet', 0)] }), auth: AUTH, sleep }), error => error === trial);
});

test('the run refuses when the recording or its AI copy is gone, or nothing was heard', async () => {
  await assert.rejects(() => jobs.run({ recordingId: 'nope', client: fakeClient(), store: fakeStore(), auth: AUTH, sleep }), /no longer saved/);
  const client = fakeClient();
  await assert.rejects(() => jobs.run({ recordingId: 'r1', client, store: fakeStore(), auth: AUTH, sleep }), /AI copy of this recording is gone/);
  await assert.rejects(
    () => jobs.run({ recordingId: 'r1', client, store: fakeStore({ pieces: [piece('meet', 0, { silent: true })] }), auth: AUTH, sleep }),
    /Nothing was heard/,
  );
  assert.equal(client.calls.length, 0);
});

test('an abort between pieces stops the run and leaves the job saved for next time', async () => {
  const controller = new AbortController();
  const pieces = [piece('meet', 0), piece('meet', 1), piece('meet', 2)];
  const store = fakeStore({ pieces });
  const client = fakeClient({ failPiece: () => { controller.abort(); return null; } });
  await assert.rejects(() => jobs.run({ recordingId: 'r1', client, store, auth: AUTH, signal: controller.signal, sleep }), { name: 'AbortError' });
  assert.equal(client.calls.filter(c => c[0] === 'putPiece').length, 1);
  assert.equal(store.recording.job.jobId, 'job-1');
  assert.deepEqual(store.deleted, []);
});
