import { ChangeDesc, Text } from '@codemirror/state';

export type MathNodeId = string;
export type DocRevision = number;

export interface TypstAstNode {
  range_id: string;
  type: string;
  from: number;
  to: number;
  snippet: string;
  is_block: boolean;
  content_hash: string;
}

export interface MathNode {
  id: MathNodeId;
  rangeId: string;
  from: number;
  to: number;
  source: string;
  displayMode: 'inline' | 'block';
  contentHash: string;
  revision: DocRevision;
}

export type MathNodeViewState =
  | { kind: 'collapsed-preview'; revision: DocRevision }
  | { kind: 'editing-island'; revision: DocRevision; selectionBias?: 'start' | 'end' }
  | { kind: 'rendering-stale'; revision: DocRevision; previousHtml?: string }
  | { kind: 'render-error'; revision: DocRevision; error: string };

export interface MathRenderRecord {
  nodeId: MathNodeId;
  sourceHash: string;
  contextHash: string;
  html: string;
  metrics?: { baselineShiftEm?: number; widthEm?: number; heightEm?: number };
}

export interface RenderTicket {
  nodeId: MathNodeId;
  docRevision: DocRevision;
  sourceHash: string;
  contextHash: string;
}

export interface ReconcileResult {
  nodes: MathNode[];
  nextNodeOrdinal: number;
}

export interface MathArchivedEntry {
  viewState?: MathNodeViewState;
  renderRecord?: MathRenderRecord;
}

export interface MathSelectionSnapshot {
  from: number;
  to: number;
  empty: boolean;
  head?: number;
}

export interface MathSelectionRangeSnapshot {
  from: number;
  to: number;
  empty: boolean;
}

export interface ChangedRegion {
  from: number;
  to: number;
}

function createMathNodeId(nextNodeOrdinal: number): MathNodeId {
  return `math:${nextNodeOrdinal}`;
}

export function hashString(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function scoreNodeReuse(previous: MathNode, nextNode: TypstAstNode): number {
  const sameDisplayMode =
    previous.displayMode === (nextNode.is_block ? 'block' : 'inline');
  if (!sameDisplayMode) return Number.NEGATIVE_INFINITY;

  const overlaps = previous.from < nextNode.to && previous.to > nextNode.from;
  const sameHash = previous.contentHash === nextNode.content_hash;
  const sameSource = previous.source === nextNode.snippet;
  const distance = Math.abs(previous.from - nextNode.from) + Math.abs(previous.to - nextNode.to);

  let score = 0;
  if (sameHash) score += 1000;
  if (sameSource) score += 100;
  if (overlaps) score += 50;
  score -= distance;

  return score;
}

export function reconcileMathNodes(
  previousNodes: readonly MathNode[],
  parsedNodes: readonly TypstAstNode[],
  revision: DocRevision,
  nextNodeOrdinal: number
): ReconcileResult {
  const available = new Map(previousNodes.map((node) => [node.id, node]));
  const nodes: MathNode[] = [];
  let nextOrdinal = nextNodeOrdinal;

  for (const parsedNode of parsedNodes) {
    let matched: MathNode | null = null;
    let matchedScore = Number.NEGATIVE_INFINITY;

    for (const candidate of available.values()) {
      const score = scoreNodeReuse(candidate, parsedNode);
      if (score > matchedScore) {
        matched = candidate;
        matchedScore = score;
      }
    }

    const nodeId =
      matched != null && matchedScore > 0
        ? matched.id
        : createMathNodeId(nextOrdinal++);

    if (matched != null) {
      available.delete(matched.id);
    }

    nodes.push({
      id: nodeId,
      rangeId: parsedNode.range_id,
      from: parsedNode.from,
      to: parsedNode.to,
      source: parsedNode.snippet,
      displayMode: parsedNode.is_block ? 'block' : 'inline',
      contentHash: parsedNode.content_hash,
      revision,
    });
  }

  return { nodes, nextNodeOrdinal: nextOrdinal };
}

export function collectChangedRegions(changes: ChangeDesc, docLength: number): ChangedRegion[] {
  const regions: ChangedRegion[] = [];
  changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    const from = Math.max(0, fromB - 64);
    const to = Math.min(docLength, toB + 64);
    const previous = regions.length > 0 ? regions[regions.length - 1] : null;
    if (previous != null && from <= previous.to) {
      previous.to = Math.max(previous.to, to);
      return;
    }
    regions.push({ from, to });
  });
  return regions;
}

export function scanMathShellNodes(source: string, regions: readonly ChangedRegion[]): TypstAstNode[] {
  const shells: TypstAstNode[] = [];

  for (const region of regions) {
    const slice = source.slice(region.from, region.to);
    let openOffset: number | null = null;

    for (let index = 0; index < slice.length; index += 1) {
      if (slice[index] !== '$') continue;
      const absoluteIndex = region.from + index;

      if (openOffset == null) {
        openOffset = absoluteIndex;
        continue;
      }

      const snippet = source.slice(openOffset, absoluteIndex + 1);
      if (snippet.length < 2) {
        openOffset = absoluteIndex;
        continue;
      }

      const inner = snippet.slice(1, -1);
      const isBlock =
        inner.includes('\n') ||
        (inner.length > 0 &&
          /^\s/.test(inner) &&
          /\s$/.test(inner));

      shells.push({
        range_id: `shell:${openOffset}:${absoluteIndex + 1}`,
        type: 'equation',
        from: openOffset,
        to: absoluteIndex + 1,
        snippet,
        is_block: isBlock,
        content_hash: hashString(snippet),
      });
      openOffset = null;
    }

    if (openOffset != null && region.to > openOffset) {
      const snippet = source.slice(openOffset, region.to);
      if (snippet.startsWith('$')) {
        shells.push({
          range_id: `shell-open:${openOffset}:${region.to}`,
          type: 'equation',
          from: openOffset,
          to: region.to,
          snippet,
          is_block: false,
          content_hash: hashString(snippet),
        });
      }
    }
  }

  return shells;
}

export function mergeShellNodes(
  existingNodes: readonly MathNode[],
  shellNodes: readonly TypstAstNode[],
  revision: DocRevision,
  nextNodeOrdinal: number
): ReconcileResult {
  const shellRegionRanges = shellNodes.map((node) => ({ from: node.from, to: node.to }));
  const preservedNodes = existingNodes.filter((node) =>
    !shellRegionRanges.some((range) => node.from < range.to && node.to > range.from)
  );
  const shellReconciled = reconcileMathNodes(existingNodes, shellNodes, revision, nextNodeOrdinal);

  return {
    nodes: [...preservedNodes, ...shellReconciled.nodes].sort((left, right) => left.from - right.from),
    nextNodeOrdinal: shellReconciled.nextNodeOrdinal,
  };
}

// A mapped node source is valid only if both delimiters survived the edit.
// Typst math always uses `$` on both ends, so a source that lost either
// delimiter is no longer renderable and must not be shown as a stale widget.
export function isMathNodeSourceValid(source: string): boolean {
  return source.length >= 2 && source.startsWith('$') && source.endsWith('$');
}

/**
 * Computes the next set of math nodes after a document change.
 *
 * Maps existing nodes through the changes and unconditionally drops any node
 * whose source delimiters were corrupted by the edit — regardless of the
 * node's prior view state (including `editing-island`).
 *
 * **Why unconditional?**  A node that was `editing-island` still shows raw
 * text, so dropping it is safe.  Keeping it risks a later
 * `transitionEditingIsland` collapsing it to `collapsed-preview`, which would
 * then render stale HTML over now-invalid text (`x$`, `$x`, …) during the
 * Rust AST debounce window — exactly the wrong-preview this function prevents.
 *
 * This is extracted as a pure function so it can be unit-tested without a
 * DOM environment.
 */
export function computeDocChangedNodes(
  nodes: readonly MathNode[],
  changes: ChangeDesc,
  doc: Text,
  revision: DocRevision
): MathNode[] {
  return mapMathNodesThroughChanges(nodes, changes, doc, revision).filter((node) =>
    isMathNodeSourceValid(node.source)
  );
}

export function mapMathNodesThroughChanges(
  nodes: readonly MathNode[],
  changes: ChangeDesc,
  doc: Text,
  revision: DocRevision
): MathNode[] {
  const mapped: MathNode[] = [];

  for (const node of nodes) {
    const from = changes.mapPos(node.from, 1);
    const to = changes.mapPos(node.to, -1);

    if (from >= to || to > doc.length) continue;

    const source = doc.sliceString(from, to);
    mapped.push({
      ...node,
      from,
      to,
      source,
      revision,
    });
  }

  return mapped;
}

export function findMathNodeBySelection(
  nodes: readonly MathNode[],
  selectionFrom: number,
  selectionTo: number,
  options?: { includeCaretBoundaries?: boolean }
): MathNode | null {
  const includeCaretBoundaries = options?.includeCaretBoundaries ?? false;

  for (const node of nodes) {
    if (selectionFrom === selectionTo) {
      if (includeCaretBoundaries) {
        if (selectionFrom >= node.from && selectionFrom <= node.to) return node;
      } else if (selectionFrom > node.from && selectionFrom < node.to) {
        return node;
      }
      continue;
    }

    const intersects = selectionFrom < node.to && selectionTo > node.from;
    if (intersects) return node;
  }

  return null;
}

export function selectionWithinNode(
  node: MathNode,
  selectionFrom: number,
  selectionTo: number
): boolean {
  return selectionFrom >= node.from && selectionTo <= node.to;
}

export function selectionTouchesNode(
  node: MathNode,
  selection: MathSelectionSnapshot,
  options?: { includeCaretBoundaries?: boolean }
): boolean {
  const includeCaretBoundaries = options?.includeCaretBoundaries ?? false;

  if (selection.empty) {
    if (includeCaretBoundaries) {
      return selection.from >= node.from && selection.from <= node.to;
    }
    return selection.from > node.from && selection.from < node.to;
  }

  return selection.from < node.to && selection.to > node.from;
}

export function shouldKeepEditingIsland(
  node: MathNode,
  selection: MathSelectionSnapshot,
  _bias?: 'start' | 'end'
): boolean {
  if (!selection.empty) {
    if (selectionWithinNode(node, selection.from, selection.to)) {
      return true;
    }
    return selectionTouchesNode(node, selection);
  }

  // Unified boundary semantics: keep editing island for any caret position
  // within [node.from, node.to] inclusive.  Both edge positions (the opening
  // and closing delimiter columns) count as "on" the formula source, so the
  // source remains visible without requiring a specific directional bias.
  // A caret strictly outside the range (< node.from or > node.to) exits.
  return selection.from >= node.from && selection.from <= node.to;
}

export function restoreArchivedEntry(
  archivedEntries: ReadonlyMap<string, MathArchivedEntry>,
  node: MathNode
): MathArchivedEntry | undefined {
  return archivedEntries.get(node.contentHash);
}

export function selectionFullyCoversNode(
  node: MathNode,
  selection: MathSelectionSnapshot
): boolean {
  return !selection.empty && selection.from <= node.from && selection.to >= node.to;
}

export function selectionPartiallyOverlapsNode(
  node: MathNode,
  selection: MathSelectionSnapshot
): boolean {
  if (selection.empty) return false;
  const overlaps = selection.from < node.to && selection.to > node.from;
  return overlaps && !selectionFullyCoversNode(node, selection) && !selectionWithinNode(node, selection.from, selection.to);
}

export function collectSelectionRevealNodeIds(
  nodes: readonly MathNode[],
  selection: MathSelectionSnapshot | readonly MathSelectionRangeSnapshot[],
  editingNodeId: string | null
): Set<string> {
  const selectionRanges = Array.isArray(selection) ? selection : [selection];
  const revealedNodeIds = new Set<string>();

  for (const selectionRange of selectionRanges) {
    for (const node of nodes) {
      if (node.id === editingNodeId) continue;

      if (
        selectionRange.empty &&
        selectionRange.from >= node.from &&
        selectionRange.from <= node.to
      ) {
        revealedNodeIds.add(node.id);
        continue;
      }

      if (selectionPartiallyOverlapsNode(node, selectionRange)) {
        revealedNodeIds.add(node.id);
        continue;
      }

      if (
        !selectionRange.empty &&
        selectionRange.from >= node.from &&
        selectionRange.to <= node.to &&
        !selectionFullyCoversNode(node, selectionRange)
      ) {
        revealedNodeIds.add(node.id);
      }
    }
  }

  return revealedNodeIds;
}
