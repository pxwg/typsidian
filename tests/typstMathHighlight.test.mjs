import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeTypstMath } from '../.tmp-tests/src/mathPreviewModel.js';

// Helper: extract token types from source at offset 0
function types(source) {
  return tokenizeTypstMath(source, 0).map((t) => t.type);
}

// Helper: extract [from, to, type] triples
function triples(source, offset = 0) {
  return tokenizeTypstMath(source, offset).map((t) => [t.from, t.to, t.type]);
}

test('dollar signs are delimiter tokens', () => {
  const tokens = tokenizeTypstMath('$x$', 0);
  assert.equal(tokens[0].type, 'delimiter');
  assert.equal(tokens[2].type, 'delimiter');
});

test('identifier token covers full word', () => {
  const tokens = tokenizeTypstMath('$alpha$', 0);
  const ident = tokens.find((t) => t.type === 'ident');
  assert.ok(ident);
  assert.equal(ident.from, 1);
  assert.equal(ident.to, 6);
});

test('number tokens: integer', () => {
  assert.deepEqual(types('$42$'), ['delimiter', 'number', 'delimiter']);
});

test('number tokens: decimal', () => {
  const tokens = tokenizeTypstMath('$3.14$', 0);
  const num = tokens.find((t) => t.type === 'number');
  assert.ok(num);
  assert.equal(num.from, 1);
  assert.equal(num.to, 5);
});

test('operator tokens', () => {
  assert.ok(types('$+$').includes('operator'));
  assert.ok(types('$=$').includes('operator'));
  assert.ok(types('$->$').includes('operator'));
  assert.ok(types('$<=$').includes('operator'));
  assert.ok(types('$!=$').includes('operator'));
});

test('accent tokens for _ and ^', () => {
  assert.ok(types('$x_i$').includes('accent'));
  assert.ok(types('$x^2$').includes('accent'));
});

test('bracket tokens', () => {
  assert.ok(types('$(x)$').includes('bracket'));
  assert.ok(types('$[a]$').includes('bracket'));
  assert.ok(types('${b}$').includes('bracket'));
});

test('hash command token', () => {
  const tokens = tokenizeTypstMath('$#sum$', 0);
  const hash = tokens.find((t) => t.type === 'hash');
  assert.ok(hash);
  assert.equal(hash.from, 1);
  assert.equal(hash.to, 5); // '#sum'
});

test('string token', () => {
  const tokens = tokenizeTypstMath('$"hi"$', 0);
  const str = tokens.find((t) => t.type === 'string');
  assert.ok(str);
  assert.equal(str.from, 1);
  assert.equal(str.to, 5); // '"hi"'
});

test('whitespace is left as a gap (no token)', () => {
  const tokens = tokenizeTypstMath('$ x $', 0);
  // should have delimiter, ident, delimiter; whitespace is not a token
  const tokenTypes = tokens.map((t) => t.type);
  assert.ok(!tokenTypes.includes('whitespace'));
  assert.deepEqual(tokenTypes, ['delimiter', 'ident', 'delimiter']);
});

test('absolute positions respect offset parameter', () => {
  // Node starts at doc position 10; source is '$x$'
  const tokens = tokenizeTypstMath('$x$', 10);
  assert.deepEqual(tokens.map((t) => [t.from, t.to]), [
    [10, 11], // $
    [11, 12], // x
    [12, 13], // $
  ]);
});

test('tokens are sorted by from position', () => {
  const tokens = tokenizeTypstMath('$sum_(i=1)^n x_i$', 0);
  for (let i = 1; i < tokens.length; i++) {
    assert.ok(
      tokens[i].from >= tokens[i - 1].to,
      `Token ${i} (from=${tokens[i].from}) overlaps previous (to=${tokens[i - 1].to})`
    );
  }
});

test('complex expression: $sum_(i=1)^n x_i$', () => {
  const tokens = tokenizeTypstMath('$sum_(i=1)^n x_i$', 0);
  const typeSeq = tokens.map((t) => t.type);
  // $ sum _ ( i = 1 ) ^ n x _ i $
  assert.deepEqual(typeSeq, [
    'delimiter', // $
    'ident',     // sum
    'accent',    // _
    'bracket',   // (
    'ident',     // i
    'operator',  // =
    'number',    // 1
    'bracket',   // )
    'accent',    // ^
    'ident',     // n
    'ident',     // x
    'accent',    // _
    'ident',     // i
    'delimiter', // $
  ]);
});

test('string with escaped quote', () => {
  const tokens = tokenizeTypstMath('$"a\\"b"$', 0);
  const str = tokens.find((t) => t.type === 'string');
  assert.ok(str);
  assert.equal(str.from, 1);
});
