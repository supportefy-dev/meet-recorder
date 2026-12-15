// Meet caption folding and coverage, pure so they can be node-tested without Meet. Meet shows one
// caption block per speaker turn and rewrites its text as words arrive: it grows, corrects its
// last words, and drops its first lines once the block gets long. The caption reader tags each
// block with a stable id and reports every change as { id, speaker, text, atSec }, atSec in
// recording time. fold() turns those updates into final lines { speaker, text, startSec, endSec }.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderCaptions = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const config = (typeof globalThis !== 'undefined' && globalThis.MeetRecorderConfig) ||
    (typeof require !== 'undefined' ? require('./config.js') : null);
  // How many leading words of an update must line up with the earlier text to count as the
  // same text with its first lines scrolled away.
  const ANCHOR_WORDS = 3;

  function words(text) {
    return String(text ?? '').split(/\s+/).filter(Boolean);
  }

  function wordKey(word) {
    return word.toLocaleLowerCase().replace(/[\p{P}\p{S}]/gu, '');
  }

  // Merges the newest text of a caption block into what was collected so far.
  // Same first word: the block was rewritten from the top (it grew or corrected words), so the
  // newest text wins. Otherwise, when the newest text starts inside the earlier text, the top
  // scrolled away and the two are joined at that point. Anything else is appended.
  function mergeText(previous, next) {
    const before = words(previous);
    const after = words(next);
    if (!after.length) return before.join(' ');
    if (!before.length || wordKey(before[0]) === wordKey(after[0])) return after.join(' ');
    const anchor = Math.min(ANCHOR_WORDS, after.length);
    for (let start = 1; start < before.length; start += 1) {
      let matched = 0;
      let aligned = true;
      for (let offset = 0; offset < anchor && start + offset < before.length; offset += 1) {
        if (wordKey(before[start + offset]) !== wordKey(after[offset])) { aligned = false; break; }
        matched += 1;
      }
      if (aligned && matched) return [...before.slice(0, start), ...after].join(' ');
    }
    return [...before, ...after].join(' ');
  }

  function fold(updates) {
    const lines = new Map();
    for (const update of updates || []) {
      if (update?.id === undefined || update.id === null || !Number.isFinite(update.atSec)) continue;
      const line = lines.get(update.id);
      const speaker = String(update.speaker ?? '').trim();
      if (!line) {
        lines.set(update.id, { speaker, text: words(update.text).join(' '), startSec: update.atSec, endSec: update.atSec });
        continue;
      }
      if (speaker) line.speaker = speaker;
      line.text = mergeText(line.text, update.text);
      line.startSec = Math.min(line.startSec, update.atSec);
      line.endSec = Math.max(line.endSec, update.atSec);
    }
    return [...lines.values()]
      .filter(line => line.text)
      .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  }

  // Share of the recording during which the captions region was on screen. intervals are
  // { startSec, endSec } in recording time; endSec null means still visible when it stopped.
  function coverage(intervals, durationSec) {
    if (!(durationSec > 0)) return 0;
    const clipped = (intervals || [])
      .map(({ startSec, endSec }) => [Math.max(0, startSec), Math.min(durationSec, endSec ?? durationSec)])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let reach = 0;
    for (const [start, end] of clipped) {
      if (end <= reach) continue;
      covered += end - Math.max(start, reach);
      reach = end;
    }
    return covered / durationSec;
  }

  function enough(share) {
    return share >= config.ai.captionsCoverage;
  }

  return { mergeText, fold, coverage, enough };
});
