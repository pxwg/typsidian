import { ChangeDesc, EditorSelection, Text } from '@codemirror/state';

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
  | { kind: 'editing-island'; revision: DocRevision }
  | {
      kind: 'rendering-stale';
      revision: DocRevision;
      previousRenderRecord?: MathRenderRecord;
    }
  | { kind: 'render-error'; revision: DocRevision; error: string };

export interface MathRenderRecord {
  nodeId: MathNodeId;
  sourceHash: string;
  contextHash: string;
  svg: string;
  metrics: {
    baselineShiftEm?: number;
    widthPt: number;
    heightPt: number;
  };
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

export type MathSelectionRangeSnapshot = MathSelectionSnapshot;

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
  const distance =
    Math.abs(previous.from - nextNode.from) +
    Math.abs(previous.to - nextNode.to);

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

export function collectChangedRegions(
  changes: ChangeDesc,
  docLength: number
): ChangedRegion[] {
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

export function scanMathShellNodes(
  source: string,
  regions: readonly ChangedRegion[]
): TypstAstNode[] {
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
        (inner.length > 0 && /^\s/.test(inner) && /\s$/.test(inner));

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
  const shellRegionRanges = shellNodes.map((node) => ({
    from: node.from,
    to: node.to,
  }));
  const preservedNodes = existingNodes.filter(
    (node) =>
      !shellRegionRanges.some(
        (range) => node.from < range.to && node.to > range.from
      )
  );
  const shellReconciled = reconcileMathNodes(
    existingNodes,
    shellNodes,
    revision,
    nextNodeOrdinal
  );

  return {
    nodes: [...preservedNodes, ...shellReconciled.nodes].sort(
      (left, right) => left.from - right.from
    ),
    nextNodeOrdinal: shellReconciled.nextNodeOrdinal,
  };
}

export function isMathNodeSourceValid(source: string): boolean {
  return source.length >= 2 && source.startsWith('$') && source.endsWith('$');
}

export function computeDocChangedNodes(
  nodes: readonly MathNode[],
  changes: ChangeDesc,
  doc: Text,
  revision: DocRevision
): MathNode[] {
  return mapMathNodesThroughChanges(nodes, changes, doc, revision).filter(
    (node) => isMathNodeSourceValid(node.source)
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

export function selectionTouchesNode(
  node: MathNode,
  selection: MathSelectionSnapshot | EditorSelection,
  options?: { includeCaretBoundaries?: boolean }
): boolean {
  const includeCaretBoundaries = options?.includeCaretBoundaries ?? false;

  if ('ranges' in selection) {
    return selection.ranges.some((range) =>
      selectionTouchesNode(
        node,
        {
          from: range.from,
          to: range.to,
          empty: range.empty,
          head: range.head,
        },
        options
      )
    );
  }

  if (selection.empty) {
    if (includeCaretBoundaries) {
      return selection.from >= node.from && selection.from <= node.to;
    }
    return selection.from > node.from && selection.from < node.to;
  }

  return selection.from <= node.to && selection.to >= node.from;
}

export function selectionWithinNode(node: MathNode, from: number, to: number): boolean {
  return from >= node.from && to <= node.to;
}

export function findMathNodeBySelection(
  nodes: readonly MathNode[],
  from: number,
  to: number,
  options?: { includeCaretBoundaries?: boolean }
): MathNode | null {
  const snapshot: MathSelectionSnapshot = { from, to, empty: from === to };
  for (const node of nodes) {
    if (selectionTouchesNode(node, snapshot, options)) {
      return node;
    }
  }
  return null;
}

export function shouldKeepEditingIsland(
  node: MathNode,
  selection: MathSelectionSnapshot,
  _bias?: 'start' | 'end'
): boolean {
  if (selection.empty) {
    return selection.from >= node.from && selection.from <= node.to;
  }
  return selection.from < node.to && selection.to > node.from;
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

// --- Typst math tokenizer ---

export type MathTokenType =
  | 'delimiter'
  | 'ident'
  | 'number'
  | 'operator'
  | 'accent'
  | 'bracket'
  | 'hash'
  | 'string';

export interface MathToken {
  from: number; // absolute document position
  to: number;
  type: MathTokenType;
}

/**
 * Tokenizes Typst math source for syntax highlighting.
 *
 * `source` is the raw text of a math node (including the `$` delimiters).
 * `offset` is the document position of `source[0]`.
 * Returns tokens in ascending order of `from`, covering only identifiable
 * syntax categories. Whitespace and unrecognized characters are left as gaps.
 */
export function tokenizeTypstMath(source: string, offset: number): MathToken[] {
  const tokens: MathToken[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];

    // Dollar sign delimiter
    if (ch === '$') {
      tokens.push({ from: offset + i, to: offset + i + 1, type: 'delimiter' });
      i += 1;
      continue;
    }

    // Hash command: #ident or bare #
    if (ch === '#') {
      let j = i + 1;
      while (j < source.length && /[a-zA-Z0-9\-_]/.test(source[j])) j++;
      tokens.push({ from: offset + i, to: offset + j, type: 'hash' });
      i = j;
      continue;
    }

    // String literal
    if (ch === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== '"') {
        if (source[j] === '\\') j++;
        j++;
      }
      if (j < source.length) j++; // consume closing quote
      tokens.push({ from: offset + i, to: offset + j, type: 'string' });
      i = j;
      continue;
    }

    // Subscript / superscript markers
    if (ch === '_' || ch === '^') {
      tokens.push({ from: offset + i, to: offset + i + 1, type: 'accent' });
      i += 1;
      continue;
    }

    // Brackets
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === '{' || ch === '}') {
      tokens.push({ from: offset + i, to: offset + i + 1, type: 'bracket' });
      i += 1;
      continue;
    }

    // Numbers (integer or decimal)
    if (ch >= '0' && ch <= '9') {
      let j = i + 1;
      while (j < source.length && source[j] >= '0' && source[j] <= '9') j++;
      // Optional decimal part
      if (
        j < source.length &&
        source[j] === '.' &&
        j + 1 < source.length &&
        source[j + 1] >= '0' &&
        source[j + 1] <= '9'
      ) {
        j++;
        while (j < source.length && source[j] >= '0' && source[j] <= '9') j++;
      }
      tokens.push({ from: offset + i, to: offset + j, type: 'number' });
      i = j;
      continue;
    }

    // Identifiers (ASCII letters only; Typst uses words like `alpha`, `sum`)
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      let j = i + 1;
      while (
        j < source.length &&
        ((source[j] >= 'a' && source[j] <= 'z') ||
          (source[j] >= 'A' && source[j] <= 'Z') ||
          (source[j] >= '0' && source[j] <= '9'))
      )
        j++;
      tokens.push({ from: offset + i, to: offset + j, type: 'ident' });
      i = j;
      continue;
    }

    // Operators (try multi-char first)
    if ('+-*/%=<>!:;,.&|~\\'.includes(ch)) {
      let j = i + 1;
      if (j < source.length) {
        const two = source.slice(i, i + 2);
        if (
          two === '->' ||
          two === '<-' ||
          two === '!=' ||
          two === '<=' ||
          two === '>=' ||
          two === ':=' ||
          two === '..'
        ) {
          j = i + 2;
        }
      }
      tokens.push({ from: offset + i, to: offset + j, type: 'operator' });
      i = j;
      continue;
    }

    // Whitespace and other characters: skip (left as styling gap)
    i += 1;
  }

  return tokens;
}

// --- Dollar auto-pair computation ---

export interface DollarPairChange {
  from: number;
  to: number;
  insert: string;
}

export interface DollarAutoPairResult {
  /** Document changes to apply, sorted by from, non-overlapping. */
  changes: DollarPairChange[];
  /** New selection ranges in post-change document coordinates. */
  selectionRanges: Array<{ anchor: number; head: number }>;
}

/**
 * Computes document changes and post-change selection positions for `$` auto-pairing.
 *
 * For each empty cursor:
 *   - If the next character is already `$`, skip over it (no document change).
 *   - Otherwise insert `$$` and place the cursor between the two delimiters.
 *
 * For each non-empty selection: wrap the selected text with `$...$` and keep the
 * content selected.
 *
 * All selection positions in the result are in post-change document coordinates,
 * accounting for character offsets introduced by earlier ranges in the same pass.
 */
export function computeDollarAutoPairEdits(
  doc: Text,
  ranges: readonly { from: number; to: number; empty: boolean; head?: number }[]
): DollarAutoPairResult {
  const changes: DollarPairChange[] = [];
  const selectionRanges: Array<{ anchor: number; head: number }> = [];
  // Accumulated insertion offset from all earlier ranges so that each
  // subsequent range's post-change position is computed correctly.
  let offset = 0;

  for (const range of ranges) {
    if (range.empty) {
      const nextChar =
        range.from < doc.length ? doc.sliceString(range.from, range.from + 1) : '';
      if (nextChar === '$') {
        // Skip over the existing closing delimiter — no document change.
        const pos = range.from + offset + 1;
        selectionRanges.push({ anchor: pos, head: pos });
      } else {
        // Count backslashes immediately before the cursor to detect escaped `\$`.
        // An odd number of consecutive backslashes means the `$` is escaped;
        // insert a single `$` and fall through without auto-pairing.
        let backslashCount = 0;
        let checkPos = range.from - 1;
        while (checkPos >= 0 && doc.sliceString(checkPos, checkPos + 1) === '\\') {
          backslashCount++;
          checkPos--;
        }
        const isEscaped = backslashCount % 2 === 1;
        if (isEscaped) {
          changes.push({ from: range.from, to: range.from, insert: '$' });
          const pos = range.from + offset + 1;
          selectionRanges.push({ anchor: pos, head: pos });
          offset += 1;
        } else {
          changes.push({ from: range.from, to: range.from, insert: '$$' });
          const pos = range.from + offset + 1;
          selectionRanges.push({ anchor: pos, head: pos });
          offset += 2;
        }
      }
    } else {
      const selLen = range.to - range.from;
      const selected = doc.sliceString(range.from, range.to);
      changes.push({ from: range.from, to: range.to, insert: `$${selected}$` });
      // Preserve the original selection direction: if the user selected
      // right-to-left (head === from), keep the caret at the opening delimiter.
      const isBackward = range.head !== undefined && range.head === range.from;
      const contentStart = range.from + offset + 1;
      const contentEnd = contentStart + selLen;
      selectionRanges.push(
        isBackward
          ? { anchor: contentEnd, head: contentStart }
          : { anchor: contentStart, head: contentEnd }
      );
      offset += 2;
    }
  }

  return { changes, selectionRanges };
}
