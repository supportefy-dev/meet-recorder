// Turns one recording's AI copy into notes: picks the source, creates (or resumes) the job,
// uploads the captions or the audio pieces, asks for the notes and saves them, then deletes the
// AI copy. pickSource and uploadable are pure; run takes the client and the store so node tests
// can drive it with fakes.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderAIJobs = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const config = (typeof globalThis !== 'undefined' && globalThis.MeetRecorderConfig) ||
    (typeof require !== 'undefined' ? require('./config.js') : null);
  const captionsLib = (typeof globalThis !== 'undefined' && globalThis.MeetRecorderCaptions) ||
    (typeof require !== 'undefined' ? require('./captions.js') : null);

  // Captions only when the switch is on and the captions region was on screen long enough;
  // audio in every other case. One source per meeting, never mixed.
  function pickSource({ captions, captionsEnabled } = {}) {
    const usable = Boolean(captionsEnabled) && Array.isArray(captions?.lines) && captions.lines.length > 0 &&
      captionsLib.enough(Number(captions.coverage) || 0);
    return usable ? 'captions' : 'audio';
  }

  function pieceKey({ track, index }) {
    return `${track}:${index}`;
  }

  // The pieces still to send: with sound, with audio, not done yet. In time order, Meet before
  // mic at the same moment.
  function uploadable(pieces, done) {
    const sent = new Set((done || []).map(pieceKey));
    return (pieces || [])
      .filter(piece => !piece.silent && piece.blob && !sent.has(pieceKey(piece)))
      .sort((a, b) => a.startSec - b.startSec || String(a.track).localeCompare(String(b.track)));
  }

  function abortError() {
    return new DOMException('Stopped.', 'AbortError');
  }

  function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // A piece that still fails with one of these after its tries is skipped; anything else (key,
  // allowance, rate) is about the whole job and stops the run.
  const SKIPPABLE = new Set(['unavailable', 'server', 'too_large']);
  const RETRYABLE = new Set(['unavailable', 'server']);

  async function sendPiece({ client, auth, jobId, piece, sleep }) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await client.putPiece({
          auth, jobId, track: piece.track, index: piece.index, blob: piece.blob, startSec: piece.startSec, durationSec: piece.durationSec,
        });
        return null;
      } catch (error) {
        if (!SKIPPABLE.has(error?.code)) throw error;
        if (!RETRYABLE.has(error.code) || attempt >= config.ai.pieceTries) return error;
        await sleep(config.ai.retryBaseMs * 2 ** (attempt - 1));
      }
    }
  }

  // Resumes the saved job when the Worker still has it, else starts a new one.
  async function openJob({ recording, client, store, auth, language, source }) {
    if (recording.job?.jobId) {
      try {
        const current = await client.getJob({ auth, jobId: recording.job.jobId });
        if (current.status !== 'failed') return { job: recording.job, done: current.done };
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
    }
    const { jobId } = await client.createJob({ auth, recordingId: recording.id, source, durationSec: recording.durationSec, language });
    const job = { jobId, source };
    await store.updateRecording(recording.id, { job });
    return { job, done: [] };
  }

  async function run({ recordingId, client, store, auth, language, captionsEnabled, onProgress, signal, sleep = defaultSleep, now = Date.now }) {
    const progress = event => { onProgress?.(event); };
    const checkAbort = () => { if (signal?.aborted) throw abortError(); };
    const recording = await store.getRecording(recordingId);
    if (!recording) throw new Error('That recording is no longer saved.');
    const [pieces, captions] = await Promise.all([store.getPieces(recordingId), store.getCaptions(recordingId)]);
    if (!pieces?.length && !captions?.lines?.length) {
      throw new Error(`The AI copy of this recording is gone. AI copies are kept for ${config.ai.aiCopyHours} hours after recording.`);
    }
    checkAbort();
    progress({ stage: 'prepare' });

    const source = recording.job?.source || pickSource({ captions, captionsEnabled });
    const sounding = (pieces || []).filter(piece => !piece.silent && piece.blob);
    if (source === 'captions' && !captions?.lines?.length) {
      throw new Error('The captions of this recording are gone, so notes cannot be made from them.');
    }
    if (source === 'audio' && !sounding.length) {
      throw new Error('Nothing was heard in this recording, so there is nothing to take notes from.');
    }
    const { job, done } = await openJob({ recording, client, store, auth, language, source });
    checkAbort();

    if (source === 'captions') {
      await client.putCaptions({ auth, jobId: job.jobId, lines: captions.lines });
      progress({ stage: 'upload', source, done: 1, total: 1, skipped: 0 });
    } else {
      const skipped = (pieces || []).length - sounding.length;
      const total = sounding.length;
      const todo = uploadable(pieces, done);
      let sent = total - todo.length;
      let failed = 0;
      if (!todo.length) progress({ stage: 'upload', source, done: sent, total, skipped });
      for (const piece of todo) {
        checkAbort();
        const error = await sendPiece({ client, auth, jobId: job.jobId, piece, sleep });
        if (error) {
          failed += 1;
          if (failed > total * config.ai.maxFailedPieceShare) throw error;
        } else {
          sent += 1;
        }
        progress({ stage: 'upload', source, done: sent, total, skipped });
      }
    }

    checkAbort();
    progress({ stage: 'notes' });
    const result = await client.notes({ auth, jobId: job.jobId });
    const saved = await store.updateRecording(recordingId, { transcript: result.transcript, notes: result.notes, job: null, notesAt: now() });
    await store.deleteAICopy(recordingId);
    progress({ stage: 'done', recording: saved });
    return saved;
  }

  return { pickSource, uploadable, run };
});
