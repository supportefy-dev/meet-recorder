// Reads Meet's captions while a recording runs. The service worker injects this file into the
// recording tab with chrome.scripting.executeScript and then sends AI_CAPTIONS_START with the
// selectors to use (data from /v1/config, or the bundled defaults) and the batch interval
// (config.ai.captionsBatchMs). Each caption block gets a stable id; changed blocks go to the
// service worker as AI_CAPTIONS batches at most once per that interval, and AI_CAPTIONS_VISIBLE reports when the captions region shows or
// hides. AI_CAPTIONS_STOP sends what is left and stops. Injecting it twice is safe: the second
// copy finds the window flag and does nothing. The tagger, the differ and the batcher touch no
// DOM, so node tests cover them.
(function (root) {
  const FLAG = '__meetRecorderCaptions';
  const REGION_CHECK_MS = 1000;

  // Hands out a stable id per caption block element, for as long as the element lives.
  function createBlockTagger(prefix = 'c') {
    const ids = new WeakMap();
    let next = 0;
    return {
      idFor(node) {
        if (!ids.has(node)) { ids.set(node, `${prefix}${next}`); next += 1; }
        return ids.get(node);
      },
    };
  }

  function clean(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  // Remembers what was sent per block id and returns only blocks whose speaker or text changed.
  // blocks: [{ id, speaker, text }].
  function createDiffer() {
    const sent = new Map();
    return {
      changes(blocks) {
        const updates = [];
        for (const block of blocks || []) {
          const speaker = clean(block.speaker);
          const text = clean(block.text);
          if (!text) continue;
          const last = sent.get(block.id);
          if (last && last.speaker === speaker && last.text === text) continue;
          sent.set(block.id, { speaker, text });
          updates.push({ id: block.id, speaker, text });
        }
        return updates;
      },
    };
  }

  // Collects updates and calls send(updates) at most once per intervalMs. A newer update for the
  // same id replaces the pending one. flush() sends whatever is pending now.
  function createBatcher({ intervalMs, send, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let pending = new Map();
    let timer = null;
    let lastSentAt = -Infinity;

    function flush() {
      if (timer !== null) { clearTimer(timer); timer = null; }
      if (!pending.size) return;
      const updates = [...pending.values()];
      pending = new Map();
      lastSentAt = now();
      send(updates);
    }

    return {
      push(updates) {
        for (const update of updates || []) {
          pending.delete(update.id);
          pending.set(update.id, update);
        }
        if (!pending.size || timer !== null) return;
        const wait = Math.max(0, lastSentAt + intervalMs - now());
        timer = setTimer(() => { timer = null; flush(); }, wait);
      },
      flush,
    };
  }

  function isShown(element) {
    if (!element || !element.isConnected) return false;
    if (typeof element.checkVisibility === 'function') return element.checkVisibility();
    return element.getClientRects().length > 0;
  }

  function safeQueryAll(scope, selector) {
    try { return [...scope.querySelectorAll(selector)]; } catch (_) { return []; }
  }

  function safeQuery(scope, selector) {
    try { return scope.querySelector(selector); } catch (_) { return null; }
  }

  // The DOM part: finds the region, watches it, and reports blocks and visibility.
  function createWatcher({ document, selectors, batchMs, send }) {
    // A fresh prefix per watcher, so a restarted reader never reuses an earlier block's id.
    const tagger = createBlockTagger(`${Date.now().toString(36)}-`);
    const differ = createDiffer();
    const batcher = createBatcher({ intervalMs: batchMs, send: updates => send({ type: 'AI_CAPTIONS', updates }) });
    let region = null;
    let observer = null;
    let visible = null;
    let regionTimer = null;

    function readBlocks() {
      if (!region) return [];
      return safeQueryAll(region, selectors.block).map(block => {
        const speakerNode = safeQuery(block, selectors.speaker);
        const textNode = safeQuery(block, selectors.text);
        return {
          id: tagger.idFor(block),
          speaker: speakerNode && speakerNode !== textNode ? speakerNode.textContent : '',
          text: textNode ? textNode.textContent : '',
        };
      });
    }

    function scan() {
      batcher.push(differ.changes(readBlocks()));
    }

    function checkRegion() {
      const found = safeQuery(document, selectors.region);
      if (found !== region) {
        observer?.disconnect();
        region = found;
        if (region) {
          observer = new MutationObserver(scan);
          observer.observe(region, { childList: true, subtree: true, characterData: true });
          scan();
        }
      }
      const shown = isShown(region);
      if (shown !== visible) {
        visible = shown;
        send({ type: 'AI_CAPTIONS_VISIBLE', visible });
      }
    }

    checkRegion();
    regionTimer = setInterval(checkRegion, REGION_CHECK_MS);

    return {
      stop() {
        clearInterval(regionTimer);
        observer?.disconnect();
        observer = null;
        if (region) scan();
        batcher.flush();
        if (visible) send({ type: 'AI_CAPTIONS_VISIBLE', visible: false });
        region = null;
      },
    };
  }

  const api = { createBlockTagger, createDiffer, createBatcher };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
    return;
  }
  if (root[FLAG]) return;
  root[FLAG] = true;

  let watcher = null;
  const send = message => { chrome.runtime.sendMessage(message).catch(() => {}); };
  chrome.runtime.onMessage.addListener(message => {
    if (message?.type === 'AI_CAPTIONS_START') {
      watcher?.stop();
      watcher = createWatcher({ document: root.document, selectors: message.selectors || {}, batchMs: message.batchMs, send });
    } else if (message?.type === 'AI_CAPTIONS_STOP') {
      watcher?.stop();
      watcher = null;
    }
    return false;
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
