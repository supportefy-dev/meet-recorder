// One meeting transcript from the two recorded tracks, and the Markdown export of a meeting's
// notes. Pure so the merge order and the export can be node-tested. Segments are
// { startSec, endSec, text, speaker? } in recording time; mic segments are always "You", Meet
// segments keep their caption name when they have one and are "Them" otherwise.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderTranscript = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const YOU = 'You';
  const THEM = 'Them';

  function clean(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  function lines(segments, speakerOf) {
    return (segments || [])
      .map(segment => ({
        speaker: speakerOf(segment),
        startSec: Number(segment.startSec),
        endSec: Number(segment.endSec ?? segment.startSec),
        text: clean(segment.text),
      }))
      .filter(line => line.text && Number.isFinite(line.startSec));
  }

  // Meet lines come before mic lines that start at the same moment (the sort is stable).
  function merge({ meet, mic } = {}) {
    return [
      ...lines(meet, segment => clean(segment.speaker) || THEM),
      ...lines(mic, () => YOU),
    ].sort((a, b) => a.startSec - b.startSec);
  }

  function pad(value) {
    return String(value).padStart(2, '0');
  }

  // mm:ss, or h:mm:ss from one hour on.
  function formatTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = `${pad(minutes)}:${pad(total % 60)}`;
    return hours ? `${hours}:${rest}` : rest;
  }

  function formatLength(seconds) {
    const minutes = Math.max(1, Math.round((Number(seconds) || 0) / 60));
    const hours = Math.floor(minutes / 60);
    if (!hours) return `${minutes} min`;
    return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  }

  function formatDate(ms) {
    const date = new Date(ms);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function actionItem(item) {
    const details = [];
    if (item.owner) details.push(`owner: ${clean(item.owner)}`);
    if (item.due) details.push(`due: ${clean(item.due)}`);
    if (Number.isFinite(item.at)) details.push(`at ${formatTime(item.at)}`);
    return `- [ ] ${clean(item.task)}${details.length ? ` (${details.join(', ')})` : ''}`;
  }

  // recording: { title, startedAt, durationSec, notes, transcript }, notes being
  // { summary, decisions[], actionItems[{ task, owner, due, at }] } or absent.
  function toMarkdown({ title, startedAt, durationSec, notes, transcript } = {}) {
    const out = [`# ${clean(title) || 'Meeting'}`, ''];
    const facts = [];
    if (Number.isFinite(startedAt)) facts.push(formatDate(startedAt));
    if (Number.isFinite(durationSec)) facts.push(formatLength(durationSec));
    if (facts.length) out.push(facts.join(', '), '');
    if (notes?.summary) out.push('## Summary', '', clean(notes.summary), '');
    if (notes?.decisions?.length) out.push('## Decisions', '', ...notes.decisions.map(decision => `- ${clean(decision)}`), '');
    if (notes?.actionItems?.length) out.push('## Action items', '', ...notes.actionItems.map(actionItem), '');
    if (transcript?.length) {
      out.push('## Transcript', '', ...transcript.map(line => `**[${formatTime(line.startSec)}] ${clean(line.speaker)}:** ${clean(line.text)}`), '');
    }
    return out.join('\n');
  }

  return { YOU, THEM, merge, formatTime, formatLength, toMarkdown };
});
