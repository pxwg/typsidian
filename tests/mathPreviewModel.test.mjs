import test from 'node:test';
import assert from 'node:assert/strict';
import { ChangeSet, Text } from '@codemirror/state';
import {
  collectChangedRegions,
  collectSelectionRevealNodeIds,
  computeDocChangedNodes,
  findMathNodeBySelection,
  hashString,
  isMathNodeSourceValid,
  mapMathNodesThroughChanges,
  mergeShellNodes,
  reconcileMathNodes,
  restoreArchivedEntry,
  scanMathShellNodes,
  selectionTouchesNode,
  selectionFullyCoversNode,
  selectionPartiallyOverlapsNode,
  selectionWithinNode,
  shouldKeepEditingIsland,
} from '../.tmp-tests/src/mathPreviewModel.js';

function astNode(overrides = {}) {
  return {
    range_id: overrides.range_id ?? 'range:1',
    type: 'equation',
    from: overrides.from ?? 2,
    to: overrides.to ?? 7,
    snippet: overrides.snippet ?? '$x$',
    is_block: overrides.is_block ?? false,
    content_hash: overrides.content_hash ?? 'hash-x',
  };
}

function mathNode(overrides = {}) {
  return {
    id: overrides.id ?? 'math:1',
    rangeId: overrides.rangeId ?? 'range:1',
    from: overrides.from ?? 2,
    to: overrides.to ?? 7,
    source: overrides.source ?? '$x$',
    displayMode: overrides.displayMode ?? 'inline',
    contentHash: overrides.contentHash ?? 'hash-x',
    revision: overrides.revision ?? 1,
  };
}

function selection(from, to = from) {
  return { from, to, empty: from === to, head: to };
}

test('reconcile reuses node id when content hash matches', () => {
  const previous = [mathNode({ id: 'math:42', from: 10, to: 15, contentHash: 'same' })];
  const parsed = [astNode({ from: 12, to: 17, content_hash: 'same' })];
  const result = reconcileMathNodes(previous, parsed, 3, 100);
  assert.equal(result.nodes[0].id, 'math:42');
  assert.equal(result.nodes[0].revision, 3);
});

test('reconcile creates new node id when hash and range do not match', () => {
  const previous = [
    mathNode({ id: 'math:42', from: 10, to: 15, source: '$x$', contentHash: 'old' }),
  ];
  const parsed = [astNode({ from: 30, to: 35, snippet: '$y$', content_hash: 'new' })];
  const result = reconcileMathNodes(previous, parsed, 2, 7);
  assert.equal(result.nodes[0].id, 'math:7');
  assert.equal(result.nextNodeOrdinal, 8);
});

test('reconcile preserves display mode from parser output', () => {
  const result = reconcileMathNodes([], [astNode({ is_block: true })], 1, 1);
  assert.equal(result.nodes[0].displayMode, 'block');
});

test('reconcile prefers same source overlap candidate', () => {
  const previous = [
    mathNode({ id: 'math:1', from: 0, to: 3, source: '$a$', contentHash: 'hash-a' }),
    mathNode({ id: 'math:2', from: 10, to: 13, source: '$b$', contentHash: 'hash-b' }),
  ];
  const parsed = [astNode({ from: 11, to: 14, snippet: '$b$', content_hash: 'hash-b' })];
  const result = reconcileMathNodes(previous, parsed, 4, 3);
  assert.equal(result.nodes[0].id, 'math:2');
});

test('mapMathNodesThroughChanges shifts node after insert before it', () => {
  const doc = Text.of(['aa $x$ bb']);
  const nodes = [mathNode({ from: 3, to: 6 })];
  const changes = ChangeSet.of([{ from: 0, insert: 'z' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 2);
  assert.equal(mapped[0].from, 4);
  assert.equal(mapped[0].to, 7);
});

test('mapMathNodesThroughChanges refreshes source slice', () => {
  const doc = Text.of(['aa $x$ bb']);
  const nodes = [mathNode({ from: 3, to: 6, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 4, to: 5, insert: 'y' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 3);
  assert.equal(mapped[0].source, '$y$');
});

test('mapMathNodesThroughChanges drops invalid collapsed nodes', () => {
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3 })];
  const changes = ChangeSet.of([{ from: 0, to: 3, insert: '' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 2);
  assert.equal(mapped.length, 0);
});

test('collectChangedRegions expands and merges adjacent ranges', () => {
  const changes = ChangeSet.of(
    [
      { from: 10, to: 11, insert: 'a' },
      { from: 20, to: 21, insert: 'b' },
    ],
    100
  );
  const regions = collectChangedRegions(changes, 100);
  assert.equal(regions.length, 1);
  assert.equal(regions[0].from, 0);
  assert.equal(regions[0].to, 85);
});

test('scanMathShellNodes finds closed shell in changed region', () => {
  const shells = scanMathShellNodes('aa $x$ bb', [{ from: 0, to: 9 }]);
  assert.equal(shells.length, 1);
  assert.equal(shells[0].snippet, '$x$');
});

test('scanMathShellNodes keeps unclosed shell while typing', () => {
  const shells = scanMathShellNodes('aa $xy', [{ from: 0, to: 6 }]);
  assert.equal(shells.length, 1);
  assert.equal(shells[0].snippet, '$xy');
  assert.equal(shells[0].range_id.startsWith('shell-open:'), true);
});

test('mergeShellNodes preserves unaffected nodes around changed shell region', () => {
  const existing = [
    mathNode({ id: 'math:1', from: 0, to: 3, source: '$a$', contentHash: 'hash-a' }),
    mathNode({ id: 'math:2', from: 10, to: 13, source: '$b$', contentHash: 'hash-b' }),
  ];
  const shells = [astNode({ from: 11, to: 14, snippet: '$c$', content_hash: 'hash-c' })];
  const merged = mergeShellNodes(existing, shells, 2, 3);
  assert.equal(merged.nodes.length, 2);
  assert.equal(merged.nodes.some((node) => node.id === 'math:1'), true);
});

test('findMathNodeBySelection ignores caret at left boundary by default', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(findMathNodeBySelection([node], 5, 5), null);
});

test('findMathNodeBySelection ignores caret at right boundary by default', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(findMathNodeBySelection([node], 10, 10), null);
});

test('findMathNodeBySelection can include caret boundaries when requested', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(
    findMathNodeBySelection([node], 5, 5, { includeCaretBoundaries: true })?.id,
    'math:1'
  );
});

test('findMathNodeBySelection finds caret strictly inside node', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(findMathNodeBySelection([node], 7, 7)?.id, 'math:1');
});

test('findMathNodeBySelection finds overlapping range selection', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(findMathNodeBySelection([node], 4, 8)?.id, 'math:1');
});

test('selectionWithinNode is true for internal range', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(selectionWithinNode(node, 6, 9), true);
});

test('selectionWithinNode is false for overlapping external range', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(selectionWithinNode(node, 4, 9), false);
});

test('selectionFullyCoversNode detects total range cover', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(selectionFullyCoversNode(node, selection(4, 11)), true);
});

test('selectionPartiallyOverlapsNode detects cross-boundary selection', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(selectionPartiallyOverlapsNode(node, selection(4, 8)), true);
});

test('selectionTouchesNode is false for caret at boundary without opt-in', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(selectionTouchesNode(node, selection(5)), false);
});

test('selectionTouchesNode is true for caret at boundary with opt-in', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(
    selectionTouchesNode(node, selection(10), { includeCaretBoundaries: true }),
    true
  );
});

test('selectionTouchesNode is true for partial overlap range', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(selectionTouchesNode(node, selection(9, 12)), true);
});

test('shouldKeepEditingIsland keeps island for caret inside node', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(7)), true);
});

test('shouldKeepEditingIsland keeps island at start boundary with start bias', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(5), 'start'), true);
});

test('shouldKeepEditingIsland keeps island at end boundary with end bias', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(10), 'end'), true);
});

// Unified boundary semantics: bias no longer gates exit at boundary positions.
test('shouldKeepEditingIsland keeps island at start boundary regardless of bias', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(5), 'end'), true);
  assert.equal(shouldKeepEditingIsland(node, selection(5), 'start'), true);
  assert.equal(shouldKeepEditingIsland(node, selection(5)), true);
});

test('shouldKeepEditingIsland keeps island at end boundary regardless of bias', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(10), 'start'), true);
  assert.equal(shouldKeepEditingIsland(node, selection(10), 'end'), true);
  assert.equal(shouldKeepEditingIsland(node, selection(10)), true);
});

test('shouldKeepEditingIsland releases island for caret just before start boundary', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(4)), false);
});

test('shouldKeepEditingIsland releases island for caret just after end boundary', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(11)), false);
});

test('shouldKeepEditingIsland keeps island for partial overlapping selection', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(4, 8)), true);
});

test('collectSelectionRevealNodeIds reveals partially overlapped nodes', () => {
  const nodes = [
    mathNode({ id: 'math:1', from: 5, to: 10 }),
    mathNode({ id: 'math:2', from: 20, to: 25 }),
  ];
  const revealed = collectSelectionRevealNodeIds(nodes, selection(8, 22), null);
  assert.deepEqual([...revealed].sort(), ['math:1', 'math:2']);
});

test('collectSelectionRevealNodeIds does not reveal fully covered node', () => {
  const nodes = [mathNode({ id: 'math:1', from: 5, to: 10 })];
  const revealed = collectSelectionRevealNodeIds(nodes, selection(0, 20), null);
  assert.equal(revealed.size, 0);
});

test('collectSelectionRevealNodeIds skips current editing node', () => {
  const nodes = [mathNode({ id: 'math:1', from: 5, to: 10 })];
  const revealed = collectSelectionRevealNodeIds(nodes, selection(6, 9), 'math:1');
  assert.equal(revealed.size, 0);
});

test('collectSelectionRevealNodeIds reveals node for caret inside range snapshot array', () => {
  const nodes = [mathNode({ id: 'math:1', from: 5, to: 10 })];
  const revealed = collectSelectionRevealNodeIds(
    nodes,
    [{ from: 7, to: 7, empty: true }],
    null
  );
  assert.deepEqual([...revealed], ['math:1']);
});

test('collectSelectionRevealNodeIds reveals multiple nodes across multi-selection', () => {
  const nodes = [
    mathNode({ id: 'math:1', from: 5, to: 10 }),
    mathNode({ id: 'math:2', from: 20, to: 25 }),
  ];
  const revealed = collectSelectionRevealNodeIds(
    nodes,
    [
      { from: 7, to: 7, empty: true },
      { from: 22, to: 22, empty: true },
    ],
    null
  );
  assert.deepEqual([...revealed].sort(), ['math:1', 'math:2']);
});

test('restoreArchivedEntry finds prior render state by content hash', () => {
  const node = mathNode({ contentHash: 'hash-x' });
  const archived = new Map([
    [
      'hash-x',
      {
        renderRecord: { nodeId: 'math:old', sourceHash: 'hash-x', html: '<span>x</span>' },
      },
    ],
  ]);
  assert.equal(restoreArchivedEntry(archived, node)?.renderRecord?.html, '<span>x</span>');
});

// ─── scanMathShellNodes known-failure cases ───────────────────────────────────
// These tests document why scanMathShellNodes is NOT used as the primary node
// source in the docChanged hot path: it produces incorrect nodes for several
// valid Typst scenarios.

test('scanMathShellNodes misses long formula when closing delimiter is outside window', () => {
  // Formula spanning 72 chars — more than the 64-char heuristic window.
  const longContent = 'x'.repeat(70);
  const longFormula = `$${longContent}$`;
  // Narrow window that only contains the opening $ but not the closing one.
  const narrowRegion = [{ from: 0, to: 64 }];
  const shells = scanMathShellNodes(longFormula, narrowRegion);
  // Produces an unclosed "shell-open" rather than a valid equation node.
  assert.equal(shells.length, 1);
  assert.ok(
    shells[0].range_id.startsWith('shell-open:'),
    'expected shell-open for out-of-window closing delimiter'
  );
});

test('scanMathShellNodes incorrectly pairs non-math dollar signs as math', () => {
  // Two dollar signs used as currency markers, not Typst math.
  const source = 'Price: $100 and $200 total';
  const regions = [{ from: 0, to: source.length }];
  const shells = scanMathShellNodes(source, regions);
  // Greedily pairs the first and second $ — this is wrong; neither is math.
  assert.equal(shells.length, 1);
  assert.equal(shells[0].snippet, '$100 and $');
});

test('scanMathShellNodes creates unclosed node when only opening delimiter is in window', () => {
  const suffix = 'y'.repeat(70);
  const source = `start $formula + ${suffix}$ end`;
  // Window around a single-sided edit — only the opening $ is in scope.
  const regions = [{ from: 0, to: 20 }];
  const shells = scanMathShellNodes(source, regions);
  // Results in a shell-open node with wrong extent.
  assert.ok(
    shells.every((s) => s.range_id.startsWith('shell-open:')),
    'expected only unclosed shell nodes for one-sided window'
  );
});

// ─── mapMathNodesThroughChanges: correct behaviour for the same scenarios ─────
// These tests verify that remapping existing nodes through document changes
// (the replacement strategy) handles all cases cleanly.

test('mapMathNodesThroughChanges preserves long formula after interior edit', () => {
  const longContent = 'x'.repeat(70);
  const source = `prefix $${longContent}$ suffix`;
  const doc = Text.of([source]);
  const nodeFrom = 7; // position of opening $
  const nodeTo = nodeFrom + 1 + 70 + 1; // $ + content + $
  const nodes = [
    mathNode({ from: nodeFrom, to: nodeTo, source: `$${longContent}$`, contentHash: 'long' }),
  ];
  // Edit a character inside the formula.
  const changes = ChangeSet.of([{ from: nodeFrom + 5, to: nodeFrom + 6, insert: 'z' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 2);
  assert.equal(mapped.length, 1, 'long-formula node must survive remapping');
  assert.ok(mapped[0].source.startsWith('$'), 'remapped source preserves opening delimiter');
  assert.ok(mapped[0].source.endsWith('$'), 'remapped source preserves closing delimiter');
});

test('mapMathNodesThroughChanges shifts node correctly after insert before opening delimiter', () => {
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 0, insert: 'prefix ' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 2);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].from, 7);
  assert.equal(mapped[0].to, 10);
  assert.equal(mapped[0].source, '$x$');
});

test('mapMathNodesThroughChanges keeps editing node intact when content is changed inside', () => {
  const doc = Text.of(['aa $x$ bb']);
  const nodes = [mathNode({ from: 3, to: 6, source: '$x$', contentHash: 'hash-x' })];
  // Typing inside the formula — replaces 'x' with 'yz'.
  const changes = ChangeSet.of([{ from: 4, to: 5, insert: 'yz' }], doc.length);
  const newDoc = changes.apply(doc);
  const mapped = mapMathNodesThroughChanges(nodes, changes, newDoc, 2);
  assert.equal(mapped.length, 1, 'node must survive interior edit');
  assert.equal(mapped[0].from, 3);
  assert.equal(mapped[0].to, 7);  // 'yz' is 2 chars vs 1, so to shifts by 1
  assert.equal(mapped[0].source, '$yz$');
});

// ─── isMathNodeSourceValid: boundary-delete safety guard ─────────────────────
// These tests cover the guard that prevents stale rendered HTML from being
// shown after a delimiter-breaking edit (e.g. `$x$` → `x$` or `$x$` → `$x`).
// The docChanged branch in mathPreviewStateField.update uses this check to drop
// mapped nodes whose source no longer has valid delimiters, so raw text shows
// immediately rather than a stale widget during the Rust AST debounce window.

test('isMathNodeSourceValid accepts well-formed inline math', () => {
  assert.equal(isMathNodeSourceValid('$x$'), true);
  assert.equal(isMathNodeSourceValid('$x + y$'), true);
});

test('isMathNodeSourceValid accepts well-formed block math', () => {
  assert.equal(isMathNodeSourceValid('$ x + y $'), true);
});

test('isMathNodeSourceValid rejects source missing opening delimiter', () => {
  // Simulates `$x$` → `x$` — opening $ was deleted.
  assert.equal(isMathNodeSourceValid('x$'), false);
});

test('isMathNodeSourceValid rejects source missing closing delimiter', () => {
  // Simulates `$x$` → `$x` — closing $ was deleted.
  assert.equal(isMathNodeSourceValid('$x'), false);
});

test('isMathNodeSourceValid rejects empty string', () => {
  assert.equal(isMathNodeSourceValid(''), false);
});

test('isMathNodeSourceValid rejects single-char source', () => {
  assert.equal(isMathNodeSourceValid('$'), false);
});

// ─── docChanged boundary-delete: combined mapping + validity filter ───────────
// Verify that the mapping + isMathNodeSourceValid filter used in the docChanged
// branch correctly drops nodes when a boundary delimiter is removed.

test('mapMathNodesThroughChanges + isMathNodeSourceValid: opening delimiter delete', () => {
  // `$x$` with the opening `$` at position 0 deleted → doc becomes `x$`
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 0, to: 1, insert: '' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 2);
  // The mapper keeps the mapped node (from/to are remapped), but the source is invalid.
  assert.equal(mapped.length, 1, 'mapper emits the node');
  assert.equal(isMathNodeSourceValid(mapped[0].source), false,
    'source must be flagged invalid so the docChanged branch drops it');
});

test('mapMathNodesThroughChanges + isMathNodeSourceValid: closing delimiter delete', () => {
  // `$x$` with the closing `$` at position 2 deleted → doc becomes `$x`
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 2, to: 3, insert: '' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 2);
  assert.equal(mapped.length, 1, 'mapper emits the node');
  assert.equal(isMathNodeSourceValid(mapped[0].source), false,
    'source must be flagged invalid so the docChanged branch drops it');
});

test('mapMathNodesThroughChanges + isMathNodeSourceValid: interior edit stays valid', () => {
  // `$x$` with `x` replaced by `y` — both delimiters intact, node must survive.
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 1, to: 2, insert: 'y' }], doc.length);
  const mapped = mapMathNodesThroughChanges(nodes, changes, changes.apply(doc), 2);
  assert.equal(mapped.length, 1);
  assert.equal(isMathNodeSourceValid(mapped[0].source), true,
    'interior edit must not invalidate the node');
  assert.equal(mapped[0].source, '$y$');
});

// ─── computeDocChangedNodes: docChanged branch integration ────────────────────
// These tests exercise the pure function that mathPreviewStateField.update uses
// for the docChanged branch.  In particular they cover the editing-island
// regression: previously the branch kept nodes with invalid source when their
// prior view state was `editing-island`, which allowed transitionEditingIsland
// to collapse them to `collapsed-preview` and render stale HTML over text like
// `x$` or `$x` during the Rust AST debounce window.

test('computeDocChangedNodes drops node when opening delimiter is deleted', () => {
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 0, to: 1, insert: '' }], doc.length);
  const result = computeDocChangedNodes(nodes, changes, changes.apply(doc), 2);
  assert.equal(result.length, 0);
});

test('computeDocChangedNodes drops node when closing delimiter is deleted', () => {
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 2, to: 3, insert: '' }], doc.length);
  const result = computeDocChangedNodes(nodes, changes, changes.apply(doc), 2);
  assert.equal(result.length, 0);
});

test('computeDocChangedNodes keeps node with valid source after interior edit', () => {
  const doc = Text.of(['$x$']);
  const nodes = [mathNode({ from: 0, to: 3, source: '$x$' })];
  const changes = ChangeSet.of([{ from: 1, to: 2, insert: 'y' }], doc.length);
  const result = computeDocChangedNodes(nodes, changes, changes.apply(doc), 2);
  assert.equal(result.length, 1);
  assert.equal(result[0].source, '$y$');
});

test('computeDocChangedNodes drops node unconditionally — no editing-island exemption', () => {
  // Regression: the old docChanged branch kept editing-island nodes even when
  // their source lost a delimiter, letting transitionEditingIsland later
  // collapse them to a stale collapsed-preview widget.
  // computeDocChangedNodes must drop any node with invalid source regardless
  // of what view state it previously had.
  const doc = Text.of(['text $x$ more']);
  const nodes = [mathNode({ id: 'math:1', from: 5, to: 8, source: '$x$' })];
  // Delete the opening $ — node was in editing-island state while the user typed.
  const changes = ChangeSet.of([{ from: 5, to: 6, insert: '' }], doc.length);
  const result = computeDocChangedNodes(nodes, changes, changes.apply(doc), 2);
  assert.equal(result.length, 0,
    'editing-island node with corrupted source must be dropped unconditionally');
});

// ─── complex / non-simple-dollar-pair Typst syntax: safe degradation ─────────
// Typst math is always delimited by $...$ at the AST level, so the Rust parser
// returns snippets that start and end with $.  isMathNodeSourceValid thus
// correctly accepts all Rust-produced nodes.
//
// For any hypothetical node whose source does NOT start/end with $ (e.g. a
// node fabricated by some future local heuristic, or corruption from an
// unexpected edit), computeDocChangedNodes drops it immediately, so the user
// sees raw text rather than a stale rendered widget.  That is the "safe
// degradation" guarantee for non-simple-dollar-pair syntax.

test('isMathNodeSourceValid accepts block math with whitespace padding', () => {
  // Block math: Typst requires leading/trailing whitespace — both delimiters present.
  assert.equal(isMathNodeSourceValid('$ x + y $'), true);
  assert.equal(isMathNodeSourceValid('$ \\alpha + \\beta $'), true);
});

test('isMathNodeSourceValid accepts multiline block math', () => {
  // Multi-line block math produced by the Rust AST — delimiters intact.
  assert.equal(isMathNodeSourceValid('$ x +\n  y $'), true);
});

test('computeDocChangedNodes safely degrades non-dollar-delimited hypothetical node', () => {
  // A node whose source somehow doesn't start/end with $ (e.g. from a future
  // broken heuristic) is immediately dropped, preventing a stale widget.
  const doc = Text.of(['some content here']);
  const nodes = [mathNode({ from: 5, to: 12, source: 'content' })]; // no $ delimiters
  const changes = ChangeSet.of([{ from: 4, to: 5, insert: 'X' }], doc.length);
  const result = computeDocChangedNodes(nodes, changes, changes.apply(doc), 2);
  assert.equal(result.length, 0,
    'non-dollar-delimited node must be dropped (safe degradation, shows raw text)');
});

// ─── common editing operations: semantic stability ────────────────────────────
// These tests verify that preview/edit switching remains stable across the
// typical editing operations called out in the acceptance criteria: cursor
// movement in/out, character insertion, character deletion, and selection
// changes.  All cases use shouldKeepEditingIsland + computeDocChangedNodes,
// the two functions that together implement the state-machine transition.

// Cursor movement: step-by-step traversal across a node's boundaries.
test('shouldKeepEditingIsland stable as cursor moves through node from left to right', () => {
  const node = mathNode({ from: 5, to: 10 });
  // One step before the node → outside
  assert.equal(shouldKeepEditingIsland(node, selection(4)), false);
  // Exactly on start boundary → inside (start edge)
  assert.equal(shouldKeepEditingIsland(node, selection(5)), true);
  // Interior positions → inside
  assert.equal(shouldKeepEditingIsland(node, selection(6)), true);
  assert.equal(shouldKeepEditingIsland(node, selection(9)), true);
  // Exactly on end boundary → inside (end edge)
  assert.equal(shouldKeepEditingIsland(node, selection(10)), true);
  // One step after the node → outside
  assert.equal(shouldKeepEditingIsland(node, selection(11)), false);
});

// Character insertion inside the node: node grows, cursor stays inside.
test('computeDocChangedNodes keeps island stable when character inserted inside', () => {
  const doc = Text.of(['text $x$ end']);
  const nodes = [mathNode({ from: 5, to: 8, source: '$x$' })];
  // Insert 'y' after x, before closing $
  const changes = ChangeSet.of([{ from: 7, to: 7, insert: 'y' }], doc.length);
  const result = computeDocChangedNodes(nodes, changes, changes.apply(doc), 2);
  assert.equal(result.length, 1, 'node survives interior insert');
  assert.equal(result[0].source, '$xy$');
});

// Character deletion inside the node: node shrinks, cursor stays inside.
test('computeDocChangedNodes keeps island stable when character deleted inside', () => {
  const doc = Text.of(['text $xy$ end']);
  const nodes = [mathNode({ from: 5, to: 9, source: '$xy$' })];
  // Delete 'y'
  const changes = ChangeSet.of([{ from: 7, to: 8, insert: '' }], doc.length);
  const result = computeDocChangedNodes(nodes, changes, changes.apply(doc), 2);
  assert.equal(result.length, 1, 'node survives interior delete');
  assert.equal(result[0].source, '$x$');
});

// Selection changes: expanding/shrinking selection across node keeps island.
test('shouldKeepEditingIsland stable across selection changes spanning node', () => {
  const node = mathNode({ from: 5, to: 10 });
  // Selection fully inside node
  assert.equal(shouldKeepEditingIsland(node, selection(6, 9)), true);
  // Selection partially overlapping (from outside left)
  assert.equal(shouldKeepEditingIsland(node, selection(3, 8)), true);
  // Selection partially overlapping (to outside right)
  assert.equal(shouldKeepEditingIsland(node, selection(7, 12)), true);
  // Selection fully covers node — still touches, island kept
  assert.equal(shouldKeepEditingIsland(node, selection(3, 13)), true);
  // Selection entirely outside — island released
  assert.equal(shouldKeepEditingIsland(node, selection(1, 4)), false);
  assert.equal(shouldKeepEditingIsland(node, selection(11, 15)), false);
});

// Cross-language hash parity: these expected values are verified against the Rust
// hash_snippet implementation in src-tauri/src/main.rs (see its #[test] module).
test('hashString produces FNV-1a 32-bit values matching Rust hash_snippet', () => {
  assert.equal(hashString('$x$'), 'e028466f');
  assert.equal(hashString('$ x $'), 'bd6ab47');
  assert.equal(hashString('$\\alpha + \\beta$'), '6d3cad74');
  assert.equal(hashString(''), '811c9dc5');
});

test('scanMathShellNodes content_hash uses same algorithm as hashString', () => {
  const shells = scanMathShellNodes('$x$', [{ from: 0, to: 3 }]);
  assert.equal(shells[0].content_hash, hashString('$x$'));
});
