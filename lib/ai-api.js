// The only file that calls the AI notes Worker. Every request gets a timeout, network errors and
// 5xx replies are retried with exponential backoff, 4xx replies never are, and every failure
// becomes an AIError whose code says what happened and whose message the UI can show as is.
// createClient takes every dependency so node tests run without a network; client() is the one
// the extension uses. The account helpers keep the cached subscription in chrome.storage.local
// in the { key, status } shape subscription.js reads.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderAIApi = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const config = (typeof globalThis !== 'undefined' && globalThis.MeetRecorderConfig) ||
    (typeof require !== 'undefined' ? require('./config.js') : null);
  const subscription = (typeof globalThis !== 'undefined' && globalThis.MeetRecorderSubscription) ||
    (typeof require !== 'undefined' ? require('./subscription.js') : null);

  function formatDay(value) {
    const date = new Date(typeof value === 'number' ? value : String(value ?? ''));
    if (value === undefined || value === null || Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  // extra: { windowEnd } for 'cap' (ms or an ISO date).
  function messageFor(code, extra = {}) {
    switch (code) {
      case 'unavailable': return 'AI notes is unavailable right now. Try again in a few minutes.';
      case 'unauthorized': return 'This AI notes key is not valid or no longer active.';
      case 'cap': {
        const day = formatDay(extra?.windowEnd);
        return day
          ? `You used all your AI notes minutes for this month. They renew on ${day}.`
          : 'You used all your AI notes minutes for this month.';
      }
      case 'trial_used': return 'The free trial was already used on this computer. Subscribe to keep using AI notes.';
      case 'rate': return 'Too many requests. Wait a minute and try again.';
      case 'too_large': return 'This is too large to send to AI notes.';
      case 'refused': return 'The AI could not write notes for this meeting. No minutes were used.';
      case 'bad_request': return 'AI notes could not accept this request.';
      default: return 'AI notes had a problem on its side. Try again in a few minutes.';
    }
  }

  class AIError extends Error {
    constructor(code, { status = null, windowEnd = null } = {}) {
      super(messageFor(code, { windowEnd }));
      this.name = 'AIError';
      this.code = code;
      this.status = status;
      this.windowEnd = windowEnd;
    }
  }

  function abortError() {
    return new DOMException('Stopped.', 'AbortError');
  }

  function errorFor(status, body) {
    const error = body && typeof body === 'object' ? body.error : null;
    if (status === 401 || status === 403) return new AIError('unauthorized', { status });
    if (status === 402) return new AIError('cap', { status, windowEnd: body?.windowEnd ?? null });
    if (status === 409 && error === 'trial_used') return new AIError('trial_used', { status });
    if (status === 413) return new AIError('too_large', { status });
    if (status === 422 && error === 'refused') return new AIError('refused', { status });
    if (status === 429) return new AIError('rate', { status });
    if (status >= 500) return new AIError('server', { status });
    return new AIError('bad_request', { status });
  }

  async function readJson(response) {
    const text = await response.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch (_) { return null; }
  }

  function defaultSleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortError()); return; }
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
      function onAbort() { clearTimeout(timer); reject(abortError()); }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function isTransient(error) {
    return error?.code === 'unavailable' || error?.code === 'server';
  }

  function createClient({
    fetch: fetchFn,
    base,
    sleep = defaultSleep,
    storage,
    random = () => crypto.randomUUID(),
    now = Date.now,
    timeouts = config.ai.timeouts,
  } = {}) {
    const ai = config.ai;
    const root = typeof base === 'string' ? base.trim().replace(/\/+$/, '') : '';

    function available() {
      return root.length > 0;
    }

    function headersFor(auth) {
      const headers = {};
      if (auth?.key) headers.Authorization = `Bearer ${auth.key}`;
      else if (auth?.installId) headers['X-Install-Id'] = auth.installId;
      return headers;
    }

    // One call with retries. Resolves the parsed JSON body, or null for an empty reply.
    async function request(method, path, { auth, query, json, blob, timeout = timeouts.standard, signal } = {}) {
      if (!available()) throw new AIError('unavailable');
      const search = query ? `?${new URLSearchParams(query)}` : '';
      const headers = headersFor(auth);
      let body;
      if (blob) {
        headers['Content-Type'] = 'audio/mpeg';
        body = blob;
      } else if (json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(json);
      }
      for (let attempt = 1; ; attempt += 1) {
        if (signal?.aborted) throw abortError();
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => controller.abort(), timeout);
        let response = null;
        let parsed = null;
        try {
          response = await fetchFn(`${root}${path}${search}`, { method, headers, body, signal: controller.signal });
          parsed = await readJson(response);
        } catch (_) {
          response = null;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        }
        if (signal?.aborted) throw abortError();
        if (response && response.status < 400) return parsed;
        const error = response ? errorFor(response.status, parsed) : new AIError('unavailable');
        if (!isTransient(error) || attempt >= ai.requestTries) throw error;
        await sleep(ai.retryBaseMs * 2 ** (attempt - 1), signal);
      }
    }

    function jobPath(jobId, rest = '') {
      return `/v1/jobs/${encodeURIComponent(jobId)}${rest}`;
    }

    // Caption selectors and feature flags. Never rejects: the bundled selectors stand in for any
    // that are missing, malformed or unreachable.
    async function getConfig() {
      const defaults = { ...ai.captionSelectors };
      let reply = null;
      try { reply = await request('GET', '/v1/config'); } catch (_) { reply = null; }
      const selectors = { ...defaults };
      if (reply?.selectors && typeof reply.selectors === 'object') {
        for (const name of Object.keys(defaults)) {
          const value = reply.selectors[name];
          if (typeof value === 'string' && value.trim()) selectors[name] = value;
        }
      }
      const flags = reply?.flags && typeof reply.flags === 'object' && !Array.isArray(reply.flags) ? { ...reply.flags } : {};
      return { selectors, flags };
    }

    async function checkout({ plan, installId }) {
      const reply = await request('POST', '/v1/checkout', { auth: { installId }, json: { plan } });
      return { url: reply?.url };
    }

    // The key bought on this install, or null while the payment is not through yet.
    async function claim({ installId }) {
      try {
        const reply = await request('GET', '/v1/claim', { auth: { installId }, query: { installId } });
        return reply?.key ? { key: reply.key } : null;
      } catch (error) {
        if (error?.status === 404) return null;
        throw error;
      }
    }

    async function status({ key }) {
      const reply = await request('GET', '/v1/status', { auth: { key } });
      return {
        active: reply?.active === true,
        plan: reply?.plan ?? null,
        windowEnd: reply?.windowEnd ?? null,
        minutesUsed: Number(reply?.minutesUsed) || 0,
        minutesCap: Number(reply?.minutesCap) || 0,
      };
    }

    async function portal({ key }) {
      const reply = await request('POST', '/v1/portal', { auth: { key } });
      return { url: reply?.url };
    }

    async function restore({ email }) {
      await request('POST', '/v1/restore', { json: { email } });
      return { ok: true };
    }

    async function createJob({ auth, recordingId, source, durationSec, language }) {
      const reply = await request('POST', '/v1/jobs', { auth, json: { recordingId, source, durationSec, language } });
      return { jobId: reply?.jobId };
    }

    async function putPiece({ auth, jobId, track, index, blob, startSec, durationSec }) {
      await request('PUT', jobPath(jobId, `/audio/${encodeURIComponent(track)}/${encodeURIComponent(index)}`), {
        auth, blob, query: { startSec: String(startSec), durationSec: String(durationSec) }, timeout: timeouts.piece,
      });
      return { ok: true };
    }

    async function putCaptions({ auth, jobId, lines }) {
      await request('POST', jobPath(jobId, '/captions'), { auth, json: { lines } });
      return { ok: true };
    }

    async function getJob({ auth, jobId }) {
      const reply = await request('GET', jobPath(jobId), { auth });
      return { status: reply?.status ?? null, done: Array.isArray(reply?.done) ? reply.done : [] };
    }

    async function notes({ auth, jobId }) {
      const reply = await request('POST', jobPath(jobId, '/notes'), { auth, timeout: timeouts.notes });
      return { transcript: Array.isArray(reply?.transcript) ? reply.transcript : [], notes: reply?.notes ?? null };
    }

    async function translate({ key, notes: meetingNotes, target }) {
      const reply = await request('POST', '/v1/translate', { auth: { key }, json: { notes: meetingNotes, target }, timeout: timeouts.translate });
      return { notes: reply?.notes ?? null };
    }

    async function ask({ key, recordingId, transcript, question, history }) {
      const reply = await request('POST', '/v1/ask', {
        auth: { key }, json: { recordingId, transcript, question, history }, timeout: timeouts.ask,
      });
      return { answer: String(reply?.answer ?? ''), left: reply?.left ?? null };
    }

    // Account helpers.

    async function installId() {
      const name = ai.installIdStorageKey;
      const stored = (await storage.get(name))[name];
      if (typeof stored === 'string' && stored) return stored;
      const id = random();
      await storage.set({ [name]: id });
      return id;
    }

    async function storeStatus(key, fresh) {
      const cached = { ...fresh, checkedAt: now() };
      await storage.set({ [ai.subscriptionStorageKey]: { key, status: cached } });
      return cached;
    }

    // Checks a pasted or claimed key and caches it with its status. A lapsed key is kept (the UI
    // shows why it lapsed); a malformed or rejected one is not.
    async function activateKey(key) {
      const trimmed = typeof key === 'string' ? key.trim() : '';
      if (!subscription.isKey(trimmed)) throw new AIError('unauthorized');
      return storeStatus(trimmed, await status({ key: trimmed }));
    }

    // Resolves the fresh status, or null with no key saved. Offline or when the Worker fails the
    // cache stays as it is (the offline grace applies) and the AIError is passed on. A key the
    // Worker rejects is cached as inactive.
    async function refreshStatus() {
      const name = ai.subscriptionStorageKey;
      const record = (await storage.get(name))[name];
      if (!subscription.statusOf(record)) return null;
      try {
        return await storeStatus(record.key, await status({ key: record.key }));
      } catch (error) {
        if (error?.code === 'unauthorized') {
          await storeStatus(record.key, { ...record.status, active: false });
        }
        throw error;
      }
    }

    async function removeKey() {
      await storage.remove(ai.subscriptionStorageKey);
    }

    // Polls claim after checkout opened, then activates the key it returns. onTick({ elapsedMs })
    // runs after every poll. Short outages and rate limits keep it polling.
    async function waitForClaim({ installId: id, signal, onTick } = {}) {
      const startedAt = now();
      for (;;) {
        if (signal?.aborted) throw abortError();
        let claimed = null;
        try {
          claimed = await claim({ installId: id });
        } catch (error) {
          if (!isTransient(error) && error?.code !== 'rate') throw error;
        }
        if (signal?.aborted) throw abortError();
        if (claimed?.key) return activateKey(claimed.key);
        const elapsedMs = now() - startedAt;
        onTick?.({ elapsedMs });
        if (elapsedMs + ai.claimPollMs >= ai.claimTimeoutMs) {
          const timeout = new Error('The payment was not confirmed in time. If you paid, restore your key by email.');
          timeout.name = 'TimeoutError';
          throw timeout;
        }
        await sleep(ai.claimPollMs, signal);
      }
    }

    return {
      available,
      sleep,
      config: getConfig,
      checkout,
      claim,
      status,
      portal,
      restore,
      createJob,
      putPiece,
      putCaptions,
      getJob,
      notes,
      translate,
      ask,
      installId,
      activateKey,
      refreshStatus,
      removeKey,
      waitForClaim,
    };
  }

  let defaultClient = null;
  function client() {
    defaultClient ||= createClient({
      fetch: (...args) => globalThis.fetch(...args),
      base: config.ai.apiBase,
      storage: chrome.storage.local,
      random: () => crypto.randomUUID(),
    });
    return defaultClient;
  }

  return { AIError, messageFor, createClient, client };
});
