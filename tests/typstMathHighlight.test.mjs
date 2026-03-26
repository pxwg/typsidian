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

// ── No-conflict / safety tests (acceptance criterion: page-wide highlight
// must not cause rendering corruption, style-override anomalies, or
// performance regression) ──────────────────────────────────────────────────

// Tokens must never overlap, so mark decorations built from them do not
// produce conflicting ranges in CodeMirror's DecorationSet.
function assertNoOverlappingTokens(source) {
  const tokens = tokenizeTypstMath(source, 0);
  for (let i = 1; i < tokens.length; i++) {
    assert.ok(
      tokens[i].from >= tokens[i - 1].to,
      `tokens overlap at index ${i}: [${tokens[i-1].from},${tokens[i-1].to}) vs [${tokens[i].from},${tokens[i].to}) in "${source}"`
    );
  }
}

// Tokens must be within [0, source.length) so decorations are never
// out-of-document-bounds, preventing CodeMirror range-set panics.
function assertTokensInBounds(source) {
  const tokens = tokenizeTypstMath(source, 0);
  for (const t of tokens) {
    assert.ok(t.from >= 0, `token.from ${t.from} < 0 in "${source}"`);
    assert.ok(t.to <= source.length, `token.to ${t.to} > source.length in "${source}"`);
  }
}

const testExpressions = [
  '$x$',
  '$alpha + beta$',
  '$sum_(i=1)^n x_i$',
  '$3.14 * r^2$',
  '$f(x) = x^2 + 2x + 1$',
  '$ A arrow.r B $',
  '$#text("hello")$',
  '$"quoted string"$',
  '$$',            // empty math
  '$   $',         // whitespace-only math
  '$a + b - c * d / e$',
  '$<=  >=  !=  ->  ...$',
];

test('no overlapping tokens for various math expressions', () => {
  for (const expr of testExpressions) {
    assertNoOverlappingTokens(expr);
  }
});

test('all tokens are within document bounds', () => {
  for (const expr of testExpressions) {
    assertTokensInBounds(expr);
  }
});

test('tokens with non-zero offset stay within [offset, offset+length)', () => {
  const source = '$x + y$';
  const offset = 42;
  const tokens = tokenizeTypstMath(source, offset);
  for (const t of tokens) {
    assert.ok(t.from >= offset, `token.from ${t.from} < offset ${offset}`);
    assert.ok(t.to <= offset + source.length, `token.to ${t.to} > offset+len`);
  }
});

test('non-overlapping invariant holds for complex nested expression', () => {
  // A realistic Typst equation with many token types interleaved
  assertNoOverlappingTokens('$integral_0^1 f(x) dif x = sum_(n=0)^oo a_n / n!$');
  assertNoOverlappingTokens('$vec(a, b) dot vec(c, d) = a c + b d$');
});
