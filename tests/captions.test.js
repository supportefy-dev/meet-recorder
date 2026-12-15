'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const captions = require('../lib/captions.js');

test('a block that grows word by word folds into one final line', () => {
  const lines = captions.fold([
    { id: 1, speaker: 'Sara', text: 'Let us', atSec: 10 },
    { id: 1, speaker: 'Sara', text: 'Let us ship', atSec: 10.6 },
    { id: 1, speaker: 'Sara', text: 'Let us ship on Monday.', atSec: 12.2 },
  ]);
  assert.deepEqual(lines, [{ speaker: 'Sara', text: 'Let us ship on Monday.', startSec: 10, endSec: 12.2 }]);
});

test('a corrected last word is replaced, not duplicated', () => {
  assert.equal(captions.mergeText('I want to by', 'I want to buy a laptop'), 'I want to buy a laptop');
});

test('a long block whose first lines scrolled away keeps the earlier words', () => {
  assert.equal(
    captions.mergeText('we agreed the budget is final and', 'budget is final and Omar owns it'),
    'we agreed the budget is final and Omar owns it',
  );
});

test('unrelated new text is appended', () => {
  assert.equal(captions.mergeText('first part', 'something else'), 'first part something else');
});

test('alignment ignores case and punctuation, and works for Arabic', () => {
  assert.equal(captions.mergeText('ok so, the plan', 'The plan is set'), 'ok so, The plan is set');
  assert.equal(captions.mergeText('نبدأ الاجتماع الآن', 'الاجتماع الآن مع سارة'), 'نبدأ الاجتماع الآن مع سارة');
});

test('separate blocks stay separate lines in time order, with the latest speaker name', () => {
  const lines = captions.fold([
    { id: 'b', speaker: 'Omar', text: 'Sounds good', atSec: 20 },
    { id: 'a', speaker: '', text: 'Hello', atSec: 5 },
    { id: 'a', speaker: 'Sara', text: 'Hello everyone', atSec: 6 },
    { id: 'b', speaker: 'Omar', text: 'Sounds good to me', atSec: 21 },
  ]);
  assert.deepEqual(lines, [
    { speaker: 'Sara', text: 'Hello everyone', startSec: 5, endSec: 6 },
    { speaker: 'Omar', text: 'Sounds good to me', startSec: 20, endSec: 21 },
  ]);
});

test('updates without an id or a time, and blocks that end empty, are dropped', () => {
  const lines = captions.fold([
    { speaker: 'X', text: 'no id', atSec: 1 },
    { id: 1, speaker: 'X', text: 'no time' },
    { id: 2, speaker: 'Y', text: '   ', atSec: 3 },
  ]);
  assert.deepEqual(lines, []);
  assert.deepEqual(captions.fold(undefined), []);
});

test('coverage merges overlapping intervals and clips them to the recording', () => {
  const share = captions.coverage([
    { startSec: -5, endSec: 30 },
    { startSec: 20, endSec: 50 },
    { startSec: 90, endSec: null },
  ], 100);
  assert.equal(share, 0.6);
  assert.equal(captions.coverage([], 100), 0);
  assert.equal(captions.coverage([{ startSec: 0, endSec: 10 }], 0), 0);
});

test('captions are good enough at 90% coverage and not below', () => {
  assert.equal(captions.enough(captions.coverage([{ startSec: 0, endSec: 90 }], 100)), true);
  assert.equal(captions.enough(captions.coverage([{ startSec: 0, endSec: 89.9 }], 100)), false);
});
