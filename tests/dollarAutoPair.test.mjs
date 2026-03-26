import test from 'node:test';
import assert from 'node:assert/strict';
import { Text } from '@codemirror/state';
import { computeDollarAutoPairEdits } from '../.tmp-tests/src/mathPreviewModel.js';

function doc(content) {
  return Text.of(content.split('\n'));
}

function cursor(from) {
  return { from, to: from, empty: true };
}

function sel(from, to) {
  return { from, to, empty: false };
}

// Backward (right-to-left) selection: head is at `from`, anchor is at `to`.
function selBack(from, to) {
  return { from, to, empty: false, head: from };
}

test('single cursor — inserts $$ and places cursor between them', () => {
  const d = doc('hello world');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(5)]);
  assert.deepEqual(changes, [{ from: 5, to: 5, insert: '$$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 6, head: 6 }]);
});

test('single cursor at start of doc', () => {
  const d = doc('abc');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(0)]);
  assert.deepEqual(changes, [{ from: 0, to: 0, insert: '$$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 1, head: 1 }]);
});

test('single cursor at end of doc — inserts $$', () => {
  const d = doc('abc');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(3)]);
  assert.deepEqual(changes, [{ from: 3, to: 3, insert: '$$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 4, head: 4 }]);
});

test('skip-over when next char is $', () => {
  const d = doc('hello$world');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(5)]);
  assert.deepEqual(changes, []);
  assert.deepEqual(selectionRanges, [{ anchor: 6, head: 6 }]);
});

test('non-empty selection — wraps with $ and keeps content selected', () => {
  const d = doc('hello world');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [sel(6, 11)]);
  assert.deepEqual(changes, [{ from: 6, to: 11, insert: '$world$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 7, head: 12 }]);
});

test('multi-cursor — each insertion offset is accumulated correctly', () => {
  // Doc: 'ab cd ef', cursors at 2 and 5
  // Range 0: insert $$ at 2 → offset becomes 2; cursor at 2+0+1=3
  // Range 1: insert $$ at 5 (pre-change) → offset was 2; cursor at 5+2+1=8
  const d = doc('ab cd ef');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(2), cursor(5)]);
  assert.deepEqual(changes, [
    { from: 2, to: 2, insert: '$$' },
    { from: 5, to: 5, insert: '$$' },
  ]);
  assert.deepEqual(selectionRanges, [
    { anchor: 3, head: 3 },
    { anchor: 8, head: 8 },
  ]);
});

test('multi-cursor skip-over — offset stays zero when no insertion', () => {
  // Doc: 'a$b c$d', cursors at 1 and 5 (both before existing $)
  const d = doc('a$b c$d');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(1), cursor(5)]);
  assert.deepEqual(changes, []);
  assert.deepEqual(selectionRanges, [
    { anchor: 2, head: 2 },
    { anchor: 6, head: 6 },
  ]);
});

test('multi-cursor mix — skip-over then insert has correct post-change positions', () => {
  // Doc: 'a$b cd', cursor at 1 (skip $) and cursor at 4 (insert $$)
  // Range 0: skip, no change, offset=0; cursor at 1+0+1=2
  // Range 1: insert $$ at 4, offset was 0; cursor at 4+0+1=5; offset becomes 2
  const d = doc('a$b cd');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(1), cursor(4)]);
  assert.deepEqual(changes, [{ from: 4, to: 4, insert: '$$' }]);
  assert.deepEqual(selectionRanges, [
    { anchor: 2, head: 2 },
    { anchor: 5, head: 5 },
  ]);
});

test('multi-cursor mix — insert then skip has correct post-change positions', () => {
  // Doc: 'ab c$d', cursor at 2 (insert) and cursor at 4 (skip $)
  // Range 0: insert $$ at 2, offset=0; cursor at 2+0+1=3; offset becomes 2
  // Range 1: next char at 4 is '$', skip; cursor at 4+2+1=7
  const d = doc('ab c$d');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(2), cursor(4)]);
  assert.deepEqual(changes, [{ from: 2, to: 2, insert: '$$' }]);
  assert.deepEqual(selectionRanges, [
    { anchor: 3, head: 3 },
    { anchor: 7, head: 7 },
  ]);
});

test('backward selection — wraps with $ and preserves backward orientation', () => {
  // User selected 'world' right-to-left: head=6, anchor=11.
  // After wrapping: content is at [7,12], head stays at 7 (opening $+1), anchor at 12.
  const d = doc('hello world');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [selBack(6, 11)]);
  assert.deepEqual(changes, [{ from: 6, to: 11, insert: '$world$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 12, head: 7 }]);
});

test('multi-cursor selections — offsets across multiple wrap operations', () => {
  // Doc: 'hello world foo', selections [0,5] and [6,11]
  // Range 0: wrap 'hello' → '$hello$', selLen=5; offset=0; anchor=0+0+1=1, head=1+5=6; offset→2
  // Range 1: wrap 'world' → '$world$', selLen=5; offset=2; anchor=6+2+1=9, head=9+5=14; offset→4
  const d = doc('hello world foo');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [sel(0, 5), sel(6, 11)]);
  assert.deepEqual(changes, [
    { from: 0, to: 5, insert: '$hello$' },
    { from: 6, to: 11, insert: '$world$' },
  ]);
  assert.deepEqual(selectionRanges, [
    { anchor: 1, head: 6 },
    { anchor: 9, head: 14 },
  ]);
});

test('escaped dollar (\\$) — inserts single $ without auto-pairing', () => {
  // User typed '\' then '$': cursor is at position 1 (after backslash).
  // The $ is escaped, so only a single $ should be inserted.
  const d = doc('\\');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(1)]);
  assert.deepEqual(changes, [{ from: 1, to: 1, insert: '$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 2, head: 2 }]);
});

test('double backslash before $ — not escaped, inserts $$', () => {
  // \\ followed by $ — two backslashes cancel each other; the $ is not escaped.
  const d = doc('\\\\');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(2)]);
  assert.deepEqual(changes, [{ from: 2, to: 2, insert: '$$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 3, head: 3 }]);
});

test('triple backslash before $ — escaped, inserts single $', () => {
  // \\\ followed by $ — three backslashes (odd), so $ is escaped.
  const d = doc('\\\\\\');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(3)]);
  assert.deepEqual(changes, [{ from: 3, to: 3, insert: '$' }]);
  assert.deepEqual(selectionRanges, [{ anchor: 4, head: 4 }]);
});

test('multi-cursor — escaped and non-escaped mix has correct offsets', () => {
  // Doc: '\\ abc', cursor at 1 (after \, escaped) and cursor at 5 (after space, not escaped)
  // Range 0: escaped → insert single $ at 1; offset becomes 1; cursor at 1+0+1=2
  // Range 1: not escaped → insert $$ at 5; offset was 1; cursor at 5+1+1=7; offset→3
  const d = doc('\\ abc');
  const { changes, selectionRanges } = computeDollarAutoPairEdits(d, [cursor(1), cursor(5)]);
  assert.deepEqual(changes, [
    { from: 1, to: 1, insert: '$' },
    { from: 5, to: 5, insert: '$$' },
  ]);
  assert.deepEqual(selectionRanges, [
    { anchor: 2, head: 2 },
    { anchor: 7, head: 7 },
  ]);
});
