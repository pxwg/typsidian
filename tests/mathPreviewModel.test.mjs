import test from 'node:test';
import assert from 'node:assert/strict';
import { ChangeSet, Text } from '@codemirror/state';
import {
  collectChangedRegions,
  collectSelectionRevealNodeIds,
  findMathNodeBySelection,
  hashString,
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

test('shouldKeepEditingIsland releases island at boundary without matching bias', () => {
  const node = mathNode({ from: 5, to: 10 });
  assert.equal(shouldKeepEditingIsland(node, selection(5), 'end'), false);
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
