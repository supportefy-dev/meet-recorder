'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const transcript = require('../lib/transcript.js');

test('the Meet and mic tracks merge in time order as Them and You', () => {
  const merged = transcript.merge({
    meet: [{ startSec: 0, endSec: 4, text: 'Hi, can you hear me?' }, { startSec: 9, endSec: 12, text: 'Great.' }],
    mic: [{ startSec: 5, endSec: 8, text: 'Yes, loud and clear.' }],
  });
  assert.deepEqual(merged, [
    { speaker: 'Them', startSec: 0, endSec: 4, text: 'Hi, can you hear me?' },
    { speaker: 'You', startSec: 5, endSec: 8, text: 'Yes, loud and clear.' },
    { speaker: 'Them', startSec: 9, endSec: 12, text: 'Great.' },
  ]);
});

test('caption names are kept for Meet lines, the mic is always You', () => {
  const merged = transcript.merge({
    meet: [{ startSec: 3, endSec: 5, text: 'Ok', speaker: 'Sara Ali' }, { startSec: 1, endSec: 2, text: 'Hello', speaker: '' }],
    mic: [{ startSec: 4, endSec: 6, text: 'Sure', speaker: 'Sara Ali' }],
  });
  assert.deepEqual(merged.map(line => line.speaker), ['Them', 'Sara Ali', 'You']);
});

test('a Meet line and a mic line starting together keep Meet first; empty text is dropped', () => {
  const merged = transcript.merge({
    meet: [{ startSec: 7, endSec: 8, text: 'meet' }, { startSec: 1, endSec: 2, text: '  ' }],
    mic: [{ startSec: 7, endSec: 9, text: 'mic' }],
  });
  assert.deepEqual(merged.map(line => line.text), ['meet', 'mic']);
  assert.deepEqual(transcript.merge(), []);
});

test('times read mm:ss under an hour and h:mm:ss from an hour on', () => {
  assert.equal(transcript.formatTime(0), '00:00');
  assert.equal(transcript.formatTime(754.9), '12:34');
  assert.equal(transcript.formatTime(3600), '1:00:00');
  assert.equal(transcript.formatTime(37230), '10:20:30');
  assert.equal(transcript.formatLength(2520), '42 min');
  assert.equal(transcript.formatLength(3900), '1 h 5 min');
  assert.equal(transcript.formatLength(7200), '2 h');
});

test('the Markdown export has the notes, the action items and a timed transcript', () => {
  const startedAt = new Date(2026, 11, 13, 9, 5).getTime();
  const markdown = transcript.toMarkdown({
    title: 'Weekly sync',
    startedAt,
    durationSec: 2520,
    notes: {
      summary: 'We agreed\non the launch.',
      decisions: ['Ship 4.6.0 on Monday'],
      actionItems: [
        { task: 'Write the release notes', owner: 'Sara', due: 'Friday', at: 754 },
        { task: 'Book the room', owner: null, due: null, at: null },
      ],
    },
    transcript: [{ speaker: 'You', startSec: 5, endSec: 8, text: 'Morning all' }],
  });
  assert.equal(markdown, [
    '# Weekly sync',
    '',
    '2026-12-13 09:05, 42 min',
    '',
    '## Summary',
    '',
    'We agreed on the launch.',
    '',
    '## Decisions',
    '',
    '- Ship 4.6.0 on Monday',
    '',
    '## Action items',
    '',
    '- [ ] Write the release notes (owner: Sara, due: Friday, at 12:34)',
    '- [ ] Book the room',
    '',
    '## Transcript',
    '',
    '**[00:05] You:** Morning all',
    '',
  ].join('\n'));
});

test('a transcript without notes exports only what it has', () => {
  assert.equal(transcript.toMarkdown({ transcript: [] }), '# Meeting\n');
});
