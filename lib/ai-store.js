// The only IndexedDB wrapper. The offscreen document, the service worker and the extension pages
// share the extension origin, so they share this one database:
//   pieces     { recordingId, track: 'meet' | 'mic', index, startSec, durationSec, silent, blob, createdAt }
//   captions   { recordingId, lines, coverage, createdAt }
//   recordings { id, title, startedAt, durationSec, mode, micUsed, aiCopyExpiresAt, job, transcript,
//                notes, translations, asks }
// Pieces and captions are the AI copy: deleted once the notes arrive, or by cleanup() when it
// expires. A recording is only deleted when the user deletes it.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderAIStore = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const config = (typeof globalThis !== 'undefined' && globalThis.MeetRecorderConfig) ||
    (typeof require !== 'undefined' ? require('./config.js') : null);
  const HOUR_MS = 3600000;
  const PIECES = 'pieces';
  const CAPTIONS = 'captions';
  const RECORDINGS = 'recordings';

  // Recording ids whose AI copy has expired. A saved recording's copy expires at its
  // aiCopyExpiresAt. A copy with no saved recording (the recording failed or is still running)
  // expires aiCopyHours after its newest piece or captions were written, so a long recording
  // that is still writing pieces keeps its copy.
  function expiredCopyIds({ recordings, copies, now }) {
    const expiresAt = new Map();
    for (const recording of recordings || []) {
      if (Number.isFinite(recording?.aiCopyExpiresAt)) expiresAt.set(recording.id, recording.aiCopyExpiresAt);
    }
    const newest = new Map();
    for (const copy of copies || []) {
      const createdAt = Number.isFinite(copy?.createdAt) ? copy.createdAt : 0;
      newest.set(copy.recordingId, Math.max(newest.get(copy.recordingId) ?? 0, createdAt));
    }
    const expired = [];
    for (const [recordingId, createdAt] of newest) {
      const deadline = expiresAt.get(recordingId) ?? createdAt + config.ai.aiCopyHours * HOUR_MS;
      if (deadline <= now) expired.push(recordingId);
    }
    return expired;
  }

  let databasePromise = null;
  function open() {
    databasePromise ||= new Promise((resolve, reject) => {
      const request = indexedDB.open(config.ai.dbName, config.ai.dbVersion);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PIECES)) db.createObjectStore(PIECES, { keyPath: ['recordingId', 'track', 'index'] });
        if (!db.objectStoreNames.contains(CAPTIONS)) db.createObjectStore(CAPTIONS, { keyPath: 'recordingId' });
        if (!db.objectStoreNames.contains(RECORDINGS)) db.createObjectStore(RECORDINGS, { keyPath: 'id' });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); databasePromise = null; };
        resolve(db);
      };
      request.onerror = () => { databasePromise = null; reject(request.error); };
    });
    return databasePromise;
  }

  function result(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  // Runs work(transaction) and resolves with its value once the transaction has committed.
  async function run(storeNames, mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeNames, mode);
      let value;
      transaction.oncomplete = () => resolve(value);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('Saving the AI copy was cancelled.'));
      Promise.resolve(work(transaction)).then(
        workValue => { value = workValue; },
        error => { try { transaction.abort(); } catch (_) { /* already finished */ } reject(error); },
      );
    });
  }

  // Every piece of one recording: compound keys starting with recordingId sort between these.
  function recordingRange(recordingId) {
    return IDBKeyRange.bound([recordingId], [recordingId, []]);
  }

  function putPiece(piece) {
    return run([PIECES], 'readwrite', transaction => {
      transaction.objectStore(PIECES).put({ createdAt: Date.now(), ...piece });
    });
  }

  function getPieces(recordingId) {
    return run([PIECES], 'readonly', transaction => result(transaction.objectStore(PIECES).getAll(recordingRange(recordingId))));
  }

  function putCaptions({ recordingId, lines, coverage }) {
    return run([CAPTIONS], 'readwrite', transaction => {
      transaction.objectStore(CAPTIONS).put({ recordingId, lines, coverage, createdAt: Date.now() });
    });
  }

  function getCaptions(recordingId) {
    return run([CAPTIONS], 'readonly', transaction => result(transaction.objectStore(CAPTIONS).get(recordingId)));
  }

  function putRecording(recording) {
    return run([RECORDINGS], 'readwrite', transaction => { transaction.objectStore(RECORDINGS).put(recording); });
  }

  function getRecording(id) {
    return run([RECORDINGS], 'readonly', transaction => result(transaction.objectStore(RECORDINGS).get(id)));
  }

  function listRecordings() {
    return run([RECORDINGS], 'readonly', transaction => result(transaction.objectStore(RECORDINGS).getAll()));
  }

  function updateRecording(id, patch) {
    return run([RECORDINGS], 'readwrite', async transaction => {
      const store = transaction.objectStore(RECORDINGS);
      const current = await result(store.get(id));
      if (!current) throw new Error('That recording is no longer saved.');
      const next = { ...current, ...patch, id };
      store.put(next);
      return next;
    });
  }

  function deleteCopies(transaction, recordingIds) {
    for (const recordingId of recordingIds) {
      transaction.objectStore(PIECES).delete(recordingRange(recordingId));
      transaction.objectStore(CAPTIONS).delete(recordingId);
    }
  }

  function deleteAICopy(recordingId) {
    return run([PIECES, CAPTIONS], 'readwrite', transaction => deleteCopies(transaction, [recordingId]));
  }

  function deleteRecording(id) {
    return run([PIECES, CAPTIONS, RECORDINGS], 'readwrite', transaction => {
      deleteCopies(transaction, [id]);
      transaction.objectStore(RECORDINGS).delete(id);
    });
  }

  // Deletes every expired AI copy and returns the recording ids it cleaned.
  async function cleanup(now = Date.now()) {
    return run([PIECES, CAPTIONS, RECORDINGS], 'readwrite', async transaction => {
      const [recordings, pieces, captions] = await Promise.all([
        result(transaction.objectStore(RECORDINGS).getAll()),
        result(transaction.objectStore(PIECES).getAll()),
        result(transaction.objectStore(CAPTIONS).getAll()),
      ]);
      const expired = expiredCopyIds({ recordings, copies: [...pieces, ...captions], now });
      deleteCopies(transaction, expired);
      return expired;
    });
  }

  return {
    expiredCopyIds,
    putPiece,
    getPieces,
    putCaptions,
    getCaptions,
    putRecording,
    getRecording,
    listRecordings,
    updateRecording,
    deleteAICopy,
    deleteRecording,
    cleanup,
  };
});
