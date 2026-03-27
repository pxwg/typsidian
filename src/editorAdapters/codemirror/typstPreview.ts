import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
  keymap,
} from '@codemirror/view';
import {
  Annotation,
  EditorSelection,
  EditorState,
  Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import {
  computeDollarAutoPairEdits,
  computeDocChangedNodes,
  DocRevision,
  findMathNodeBySelection,
  MathNode,
  MathArchivedEntry,
  MathNodeViewState,
  MathRenderRecord,
  reconcileMathNodes,
  RenderTicket,
  restoreArchivedEntry,
  selectionTouchesNode,
  tokenizeTypstMath,
  MathTokenType,
} from './mathPreviewModel';
import type { MathSyntaxNode } from '../../mathSyntax/types';

export type { MathSyntaxNode } from '../../mathSyntax/types';

export interface MathPreviewEditorAPI {
  analyze(source: string): Promise<MathSyntaxNode[]>;
  renderMath: (
    snippet: string,
    isBlock: boolean,
    context: TypstRenderContext
  ) => Promise<RenderedMathPayload>;
  debounceMs?: number;
}

export interface TypstRenderContext {
  cssColor: string;
  fontSizePx: number;
}

export interface RenderedMathPayload {
  svg: string;
  widthPt: number;
  heightPt: number;
  baselineShiftEm?: number;
}

interface RenderedMathUpdate {
  ticket: RenderTicket;
  rendered?: RenderedMathPayload;
  error?: string;
}

interface MeasuredBlockHeightUpdate {
  nodeId: string;
  heightPx: number;
}

interface ExpansionRequest {
  epoch: number;
  pendingSelection: EditorSelection;
  requestedNodeIds: string[];
}

interface MaterializedExpansionUpdate {
  epoch: number;
  nodeIds: string[];
}

interface MathPreviewState {
  docRevision: DocRevision;
  nextNodeOrdinal: number;
  nodes: MathNode[];
  viewStates: Map<string, MathNodeViewState>;
  renderRecords: Map<string, MathRenderRecord>;
  archivedEntries: Map<string, MathArchivedEntry>;
  expandedNodeIds: Set<string>;
  currentContextHash: string;
  blockPreviewHeights: Map<string, number>;
  requestedExpandedBlockNodeIds: Set<string>;
  materializedExpandedBlockNodeIds: Set<string>;
  pendingSelection: EditorSelection | null;
  expansionBarrierActive: boolean;
  expansionEpoch: number;
}

function createEmptyMathPreviewState(): MathPreviewState {
  return {
    docRevision: 0,
    nextNodeOrdinal: 1,
    nodes: [],
    viewStates: new Map(),
    renderRecords: new Map(),
    archivedEntries: new Map(),
    expandedNodeIds: new Set(),
    currentContextHash: '',
    blockPreviewHeights: new Map(),
    requestedExpandedBlockNodeIds: new Set(),
    materializedExpandedBlockNodeIds: new Set(),
    pendingSelection: null,
    expansionBarrierActive: false,
    expansionEpoch: 0,
  };
}

function parseCssPixelValue(value: string, fallback: number): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function measureEditorMetrics(host: HTMLElement): TypstRenderContext {
  const computed = window.getComputedStyle(host);
  const fontSizePx = parseCssPixelValue(computed.fontSize, 16);

  return {
    cssColor: computed.color,
    fontSizePx,
  };
}

function renderContextHash(context: TypstRenderContext): string {
  return `${context.cssColor}:${Number(context.fontSizePx.toFixed(3))}`;
}

const setParsedNodesEffect = StateEffect.define<MathSyntaxNode[]>();
const setRenderedMathEffect = StateEffect.define<RenderedMathUpdate[]>();
const setContextHashEffect = StateEffect.define<string>();
const setMeasuredBlockHeightsEffect =
  StateEffect.define<MeasuredBlockHeightUpdate[]>();
const setExpansionRequestEffect = StateEffect.define<ExpansionRequest>();
const setMaterializedExpansionEffect =
  StateEffect.define<MaterializedExpansionUpdate>();
const resolveExpansionBarrierEffect = StateEffect.define<{ epoch: number }>();
const bypassExpansionBarrierAnnotation = Annotation.define<boolean>();

function setsEqual(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>
): boolean {
  return (
    left.size === right.size && [...left].every((value) => right.has(value))
  );
}

function toNodeIdSet(values: readonly string[]): Set<string> {
  return new Set(values);
}

function filterNodeIdSet(
  values: ReadonlySet<string>,
  predicate: (value: string) => boolean
): Set<string> {
  return new Set([...values].filter(predicate));
}

function intersectNodeIdSets(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>
): Set<string> {
  return filterNodeIdSet(left, (value) => right.has(value));
}

function activeBlockNodeIds(nodes: readonly MathNode[]): Set<string> {
  return new Set(
    nodes.filter((node) => node.displayMode === 'block').map((node) => node.id)
  );
}

function allRequestedBlocksMaterialized(
  requestedNodeIds: ReadonlySet<string>,
  materializedNodeIds: ReadonlySet<string>
): boolean {
  return [...requestedNodeIds].every((nodeId) =>
    materializedNodeIds.has(nodeId)
  );
}

function selectionChanged(tr: Transaction): boolean {
  return !tr.startState.selection.eq(tr.newSelection);
}

function transactionUserEvent(tr: Transaction): string | undefined {
  if (tr.isUserEvent('select.pointer')) return 'select.pointer';
  if (tr.isUserEvent('select')) return 'select';
  return undefined;
}

function makeBlockedSelectionTransaction(
  tr: Transaction,
  previewState: MathPreviewState,
  requestedNodeIds: ReadonlySet<string>
) {
  const effects = [
    ...tr.effects,
    setExpansionRequestEffect.of({
      epoch: previewState.expansionEpoch + 1,
      pendingSelection: tr.newSelection,
      requestedNodeIds: [...requestedNodeIds],
    }),
  ];

  return {
    selection: tr.startState.selection,
    effects,
    scrollIntoView: false,
    userEvent: transactionUserEvent(tr),
  };
}

function getNodeById(
  nodes: readonly MathNode[],
  nodeId: string | null
): MathNode | null {
  if (nodeId == null) return null;
  return nodes.find((node) => node.id === nodeId) ?? null;
}

function getCollapsedViewState(node: MathNode): MathNodeViewState {
  return { kind: 'collapsed-preview', revision: node.revision };
}

function getStaleViewState(
  node: MathNode,
  previousRenderRecord?: MathRenderRecord
): MathNodeViewState {
  return {
    kind: 'rendering-stale',
    revision: node.revision,
    previousRenderRecord,
  };
}

function getExpandedViewState(node: MathNode): MathNodeViewState {
  return { kind: 'editing-island', revision: node.revision };
}

function collectRequestedBlockExpandedNodeIds(
  nodes: readonly MathNode[],
  selection: EditorSelection
): Set<string> {
  const expanded = new Set<string>();

  for (const node of nodes) {
    if (node.displayMode !== 'block') continue;
    if (
      selectionTouchesNode(node, selection, { includeCaretBoundaries: true })
    ) {
      expanded.add(node.id);
    }
  }

  return expanded;
}

function collectDisplayExpandedNodeIds(
  nodes: readonly MathNode[],
  selection: EditorSelection,
  requestedExpandedBlockNodeIds: ReadonlySet<string>
): Set<string> {
  const expanded = new Set<string>();

  for (const node of nodes) {
    if (node.displayMode === 'block') {
      if (requestedExpandedBlockNodeIds.has(node.id)) {
        expanded.add(node.id);
      }
      continue;
    }

    if (
      selectionTouchesNode(node, selection, { includeCaretBoundaries: true })
    ) {
      expanded.add(node.id);
    }
  }

  return expanded;
}

function updateArchivedEntries(
  archivedEntries: ReadonlyMap<string, MathArchivedEntry>,
  previousState: MathPreviewState,
  nextNodes: readonly MathNode[]
): Map<string, MathArchivedEntry> {
  const nextArchivedEntries = new Map(archivedEntries);
  const activeIds = new Set(nextNodes.map((node) => node.id));

  for (const node of previousState.nodes) {
    if (activeIds.has(node.id)) continue;

    nextArchivedEntries.set(node.contentHash, {
      viewState: previousState.viewStates.get(node.id),
      renderRecord: previousState.renderRecords.get(node.id),
    });
  }

  return nextArchivedEntries;
}

function reconcileViewState(
  previousState: MathPreviewState,
  nextNodes: readonly MathNode[],
  selection: EditorSelection,
  currentContextHash: string,
  requestedExpandedBlockNodeIds: ReadonlySet<string>
): Pick<MathPreviewState, 'viewStates' | 'renderRecords' | 'expandedNodeIds'> {
  const nextViewStates = new Map<string, MathNodeViewState>();
  const nextRenderRecords = new Map<string, MathRenderRecord>();
  const expandedNodeIds = collectDisplayExpandedNodeIds(
    nextNodes,
    selection,
    requestedExpandedBlockNodeIds
  );

  for (const node of nextNodes) {
    const previousViewState = previousState.viewStates.get(node.id);

    if (previousViewState?.kind === 'render-error') {
      nextViewStates.set(node.id, {
        ...previousViewState,
        revision: node.revision,
      });
    } else if (expandedNodeIds.has(node.id)) {
      nextViewStates.set(node.id, getExpandedViewState(node));
    } else {
      const archivedEntry = restoreArchivedEntry(
        previousState.archivedEntries,
        node
      );
      const previousRenderRecord =
        previousState.renderRecords.get(node.id) ?? archivedEntry?.renderRecord;
      nextViewStates.set(
        node.id,
        getStaleViewState(node, previousRenderRecord)
      );

      if (archivedEntry?.viewState?.kind === 'render-error') {
        nextViewStates.set(node.id, {
          ...archivedEntry.viewState,
          revision: node.revision,
        });
      }
    }

    const previousRenderRecord =
      previousState.renderRecords.get(node.id) ??
      restoreArchivedEntry(previousState.archivedEntries, node)?.renderRecord;
    const contextMatches =
      currentContextHash === '' ||
      previousRenderRecord?.contextHash === currentContextHash;

    if (
      previousRenderRecord?.sourceHash === node.contentHash &&
      contextMatches
    ) {
      nextRenderRecords.set(node.id, previousRenderRecord);
      if (!expandedNodeIds.has(node.id)) {
        nextViewStates.set(node.id, getCollapsedViewState(node));
      }
    }
  }

  return {
    viewStates: nextViewStates,
    renderRecords: nextRenderRecords,
    expandedNodeIds,
  };
}

function syncExpandedNodes(
  previewState: MathPreviewState,
  selection: EditorSelection
): MathPreviewState {
  const requestedExpandedBlockNodeIds = previewState.expansionBarrierActive
    ? previewState.requestedExpandedBlockNodeIds
    : collectRequestedBlockExpandedNodeIds(previewState.nodes, selection);
  const materializedExpandedBlockNodeIds = intersectNodeIdSets(
    previewState.materializedExpandedBlockNodeIds,
    requestedExpandedBlockNodeIds
  );
  const expandedNodeIds = collectDisplayExpandedNodeIds(
    previewState.nodes,
    selection,
    requestedExpandedBlockNodeIds
  );
  const sameExpandedSet = setsEqual(
    expandedNodeIds,
    previewState.expandedNodeIds
  );
  const sameRequestedBlocks = setsEqual(
    requestedExpandedBlockNodeIds,
    previewState.requestedExpandedBlockNodeIds
  );
  const sameMaterializedBlocks = setsEqual(
    materializedExpandedBlockNodeIds,
    previewState.materializedExpandedBlockNodeIds
  );

  if (sameExpandedSet && sameRequestedBlocks && sameMaterializedBlocks) {
    return previewState;
  }

  const viewStates = new Map(previewState.viewStates);

  for (const node of previewState.nodes) {
    if (expandedNodeIds.has(node.id)) {
      viewStates.set(node.id, getExpandedViewState(node));
      continue;
    }

    const existing = viewStates.get(node.id);
    if (existing?.kind === 'render-error') continue;

    const renderRecord = previewState.renderRecords.get(node.id);
    const contextMatches =
      previewState.currentContextHash === '' ||
      renderRecord?.contextHash === previewState.currentContextHash;

    if (renderRecord?.sourceHash === node.contentHash && contextMatches) {
      viewStates.set(node.id, getCollapsedViewState(node));
    } else {
      viewStates.set(node.id, getStaleViewState(node, renderRecord));
    }
  }

  return {
    ...previewState,
    viewStates,
    expandedNodeIds,
    requestedExpandedBlockNodeIds,
    materializedExpandedBlockNodeIds,
  };
}

const mathPreviewStateField = StateField.define<MathPreviewState>({
  create() {
    return createEmptyMathPreviewState();
  },
  update(value, tr) {
    let nextState = value;

    if (tr.docChanged) {
      const docRevision = value.docRevision + 1;
      const mappedNodes = computeDocChangedNodes(
        value.nodes,
        tr.changes,
        tr.state.doc,
        docRevision
      );
      const activeBlockIds = activeBlockNodeIds(mappedNodes);
      const requestedExpandedBlockNodeIds = filterNodeIdSet(
        value.requestedExpandedBlockNodeIds,
        (nodeId) => activeBlockIds.has(nodeId)
      );
      const nextExpandedNodeIds = collectDisplayExpandedNodeIds(
        mappedNodes,
        tr.state.selection,
        requestedExpandedBlockNodeIds
      );
      const nextViewStates = new Map<string, MathNodeViewState>();

      for (const node of mappedNodes) {
        if (nextExpandedNodeIds.has(node.id)) {
          nextViewStates.set(node.id, getExpandedViewState(node));
          continue;
        }

        const previousRenderRecord = value.renderRecords.get(node.id);
        nextViewStates.set(
          node.id,
          getStaleViewState(node, previousRenderRecord)
        );
      }

      nextState = {
        ...value,
        docRevision,
        nodes: mappedNodes,
        nextNodeOrdinal: value.nextNodeOrdinal,
        viewStates: nextViewStates,
        archivedEntries: updateArchivedEntries(
          value.archivedEntries,
          value,
          mappedNodes
        ),
        expandedNodeIds: nextExpandedNodeIds,
        blockPreviewHeights: new Map(
          [...value.blockPreviewHeights].filter(([nodeId]) =>
            mappedNodes.some((node) => node.id === nodeId)
          )
        ),
        requestedExpandedBlockNodeIds,
        materializedExpandedBlockNodeIds: filterNodeIdSet(
          value.materializedExpandedBlockNodeIds,
          (nodeId) => activeBlockIds.has(nodeId)
        ),
        pendingSelection: value.pendingSelection?.map(tr.changes) ?? null,
      };
    }

    for (const effect of tr.effects) {
      if (effect.is(setContextHashEffect)) {
        nextState = { ...nextState, currentContextHash: effect.value };
        continue;
      }

      if (effect.is(setParsedNodesEffect)) {
        const reconciled = reconcileMathNodes(
          nextState.nodes,
          effect.value,
          nextState.docRevision,
          nextState.nextNodeOrdinal
        );
        const archivedEntries = updateArchivedEntries(
          nextState.archivedEntries,
          nextState,
          reconciled.nodes
        );
        const reconciledState = reconcileViewState(
          { ...nextState, archivedEntries },
          reconciled.nodes,
          tr.state.selection,
          nextState.currentContextHash,
          nextState.requestedExpandedBlockNodeIds
        );
        const activeBlockIds = activeBlockNodeIds(reconciled.nodes);
        nextState = {
          ...nextState,
          nodes: reconciled.nodes,
          nextNodeOrdinal: reconciled.nextNodeOrdinal,
          archivedEntries,
          requestedExpandedBlockNodeIds: filterNodeIdSet(
            nextState.requestedExpandedBlockNodeIds,
            (nodeId) => activeBlockIds.has(nodeId)
          ),
          materializedExpandedBlockNodeIds: filterNodeIdSet(
            nextState.materializedExpandedBlockNodeIds,
            (nodeId) => activeBlockIds.has(nodeId)
          ),
          ...reconciledState,
        };
        continue;
      }

      if (effect.is(setRenderedMathEffect)) {
        let renderRecords = nextState.renderRecords;
        let viewStates = nextState.viewStates;

        for (const update of effect.value) {
          const node = getNodeById(nextState.nodes, update.ticket.nodeId);
          if (node == null) continue;
          if (node.revision !== update.ticket.docRevision) continue;
          if (node.contentHash !== update.ticket.sourceHash) continue;
          if (
            nextState.currentContextHash !== '' &&
            update.ticket.contextHash !== nextState.currentContextHash
          ) {
            continue;
          }

          if (renderRecords === nextState.renderRecords) {
            renderRecords = new Map(renderRecords);
          }
          if (viewStates === nextState.viewStates) {
            viewStates = new Map(viewStates);
          }

          if (update.error != null) {
            viewStates.set(node.id, {
              kind: 'render-error',
              revision: node.revision,
              error: update.error,
            });
            continue;
          }

          if (update.rendered == null) continue;

          renderRecords.set(node.id, {
            nodeId: node.id,
            sourceHash: node.contentHash,
            contextHash: update.ticket.contextHash,
            svg: update.rendered.svg,
            metrics: {
              widthPt: update.rendered.widthPt,
              heightPt: update.rendered.heightPt,
              baselineShiftEm: update.rendered.baselineShiftEm,
            },
          });
          viewStates.set(node.id, getCollapsedViewState(node));
        }

        nextState = {
          ...nextState,
          renderRecords,
          viewStates,
        };
        continue;
      }

      if (effect.is(setMeasuredBlockHeightsEffect)) {
        const activeIds = new Set(nextState.nodes.map((node) => node.id));
        let blockPreviewHeights = nextState.blockPreviewHeights;

        for (const update of effect.value) {
          if (!activeIds.has(update.nodeId)) continue;
          const heightPx = Math.max(0, Math.round(update.heightPx));
          const previousHeight = blockPreviewHeights.get(update.nodeId);
          if (previousHeight === heightPx) continue;

          if (blockPreviewHeights === nextState.blockPreviewHeights) {
            blockPreviewHeights = new Map(blockPreviewHeights);
          }

          blockPreviewHeights.set(update.nodeId, heightPx);
        }

        if (blockPreviewHeights !== nextState.blockPreviewHeights) {
          nextState = {
            ...nextState,
            blockPreviewHeights,
          };
        }
        continue;
      }

      if (effect.is(setExpansionRequestEffect)) {
        const requestedExpandedBlockNodeIds = toNodeIdSet(
          effect.value.requestedNodeIds
        );
        nextState = {
          ...nextState,
          requestedExpandedBlockNodeIds,
          materializedExpandedBlockNodeIds: intersectNodeIdSets(
            nextState.materializedExpandedBlockNodeIds,
            requestedExpandedBlockNodeIds
          ),
          pendingSelection: effect.value.pendingSelection,
          expansionBarrierActive: true,
          expansionEpoch: effect.value.epoch,
        };
        continue;
      }

      if (effect.is(setMaterializedExpansionEffect)) {
        if (effect.value.epoch !== nextState.expansionEpoch) continue;
        let materializedExpandedBlockNodeIds =
          nextState.materializedExpandedBlockNodeIds;

        for (const nodeId of effect.value.nodeIds) {
          if (!nextState.requestedExpandedBlockNodeIds.has(nodeId)) continue;
          if (materializedExpandedBlockNodeIds.has(nodeId)) continue;
          if (
            materializedExpandedBlockNodeIds ===
            nextState.materializedExpandedBlockNodeIds
          ) {
            materializedExpandedBlockNodeIds = new Set(
              materializedExpandedBlockNodeIds
            );
          }
          materializedExpandedBlockNodeIds.add(nodeId);
        }

        if (
          materializedExpandedBlockNodeIds !==
          nextState.materializedExpandedBlockNodeIds
        ) {
          nextState = {
            ...nextState,
            materializedExpandedBlockNodeIds,
          };
        }
        continue;
      }

      if (effect.is(resolveExpansionBarrierEffect)) {
        if (effect.value.epoch !== nextState.expansionEpoch) continue;
        nextState = {
          ...nextState,
          pendingSelection: null,
          expansionBarrierActive: false,
        };
        continue;
      }
    }

    if (tr.docChanged || tr.selection) {
      nextState = syncExpandedNodes(nextState, tr.state.selection);
    }

    return nextState;
  },
});

class MathWidget extends WidgetType {
  constructor(
    readonly node: MathNode,
    readonly html: string,
    readonly isBlock: boolean
  ) {
    super();
  }

  eq(other: MathWidget) {
    return (
      this.node.id === other.node.id &&
      this.node.contentHash === other.node.contentHash &&
      this.html === other.html &&
      this.isBlock === other.isBlock
    );
  }

  toDOM(_view: EditorView) {
    const element = document.createElement(this.isBlock ? 'div' : 'span');
    element.className = this.isBlock
      ? 'cm-typst-math-wrapper cm-typst-block-preview'
      : 'cm-typst-math-wrapper cm-typst-inline-preview';
    element.style.pointerEvents = 'none';
    element.style.userSelect = 'none';
    element.setAttribute('aria-hidden', 'true');
    element.innerHTML = this.html;
    return element;
  }

  ignoreEvent() {
    return true;
  }
}

class BlockSlotWidget extends WidgetType {
  constructor(readonly heightPx: number) {
    super();
  }

  eq(other: BlockSlotWidget) {
    return this.heightPx === other.heightPx;
  }

  toDOM() {
    const element = document.createElement('div');
    element.className = 'cm-typst-block-slot';
    element.setAttribute('aria-hidden', 'true');
    element.style.height = `${this.heightPx}px`;
    return element;
  }

  ignoreEvent() {
    return true;
  }
}

function placeholderHtml(isBlock: boolean): string {
  if (isBlock) {
    return '<div class="typst-display-math"><span style="color: inherit; font: inherit; opacity: 0.5;">...</span></div>';
  }

  return '<span class="typst-inline-math" style="color: inherit; font: inherit; opacity: 0.5;">...</span>';
}

function renderHtmlFromRecord(
  renderRecord: MathRenderRecord,
  displayMode: MathNode['displayMode']
): string {
  const baselineShiftEm = renderRecord.metrics.baselineShiftEm ?? 0;
  return displayMode === 'block'
    ? `<div class="typst-display-math">${renderRecord.svg}</div>`
    : `<span class="typst-inline-math" style="vertical-align: -${baselineShiftEm}em;">${renderRecord.svg}</span>`;
}

function renderHtmlForNode(
  previewState: MathPreviewState,
  node: MathNode
): string {
  const renderRecord = previewState.renderRecords.get(node.id);
  const viewState = previewState.viewStates.get(node.id);

  if (
    viewState?.kind === 'rendering-stale' &&
    viewState.previousRenderRecord != null
  ) {
    return renderHtmlFromRecord(
      viewState.previousRenderRecord,
      node.displayMode
    );
  }

  if (viewState?.kind === 'render-error') {
    return `<span style="color: #ef4444; border: 1px dashed #ef4444; padding: 2px 4px;">${viewState.error}</span>`;
  }

  return renderRecord != null
    ? renderHtmlFromRecord(renderRecord, node.displayMode)
    : placeholderHtml(node.displayMode === 'block');
}

function blockNodeSharesLineWithText(
  state: EditorState,
  node: MathNode
): boolean {
  const startLine = state.doc.lineAt(node.from);
  const endLine = state.doc.lineAt(node.to);
  const before = startLine.text.slice(0, node.from - startLine.from).trim();
  const after = endLine.text.slice(node.to - endLine.from).trim();
  return before.length > 0 || after.length > 0;
}

function currentFontSizePx(previewState: MathPreviewState): number | null {
  const separator = previewState.currentContextHash.lastIndexOf(':');
  if (separator < 0) return null;
  const parsed = Number.parseFloat(
    previewState.currentContextHash.slice(separator + 1)
  );
  return Number.isFinite(parsed) ? parsed : null;
}

function estimateBlockPreviewHeightPx(
  previewState: MathPreviewState,
  node: MathNode
): number {
  const fontSizePx = currentFontSizePx(previewState) ?? 16;
  const renderRecord = previewState.renderRecords.get(node.id);
  const viewState = previewState.viewStates.get(node.id);
  const staleRecord =
    viewState?.kind === 'rendering-stale'
      ? viewState.previousRenderRecord
      : undefined;
  const heightPt =
    renderRecord?.metrics.heightPt ?? staleRecord?.metrics.heightPt;

  if (heightPt != null && Number.isFinite(heightPt) && heightPt > 0) {
    const heightPx = heightPt / 0.75;
    return Math.max(fontSizePx * 1.5, heightPx);
  }

  return fontSizePx * 1.5;
}

function estimateBlockSourceHeightPx(
  state: EditorState,
  previewState: MathPreviewState,
  node: MathNode
): number {
  const startLine = state.doc.lineAt(node.from).number;
  const endLine = state.doc.lineAt(node.to).number;
  const lineCount = Math.max(1, endLine - startLine + 1);
  const fontSizePx = currentFontSizePx(previewState) ?? 16;
  const lineHeightPx = fontSizePx * 1.5;
  return lineCount * lineHeightPx;
}

function blockSpacerHeightPx(
  state: EditorState,
  previewState: MathPreviewState,
  node: MathNode
): number {
  const previewHeight =
    previewState.blockPreviewHeights.get(node.id) ??
    estimateBlockPreviewHeightPx(previewState, node);

  if (blockNodeSharesLineWithText(state, node)) {
    return previewHeight;
  }

  return Math.max(
    0,
    previewHeight - estimateBlockSourceHeightPx(state, previewState, node)
  );
}

function buildInlineMathDecorations(state: EditorState): DecorationSet {
  const previewState = state.field(mathPreviewStateField);
  const builder = new RangeSetBuilder<Decoration>();
  let lastTo = -1;

  for (const node of previewState.nodes) {
    if (node.to > state.doc.length) continue;
    if (node.from < lastTo) continue;
    if (node.displayMode !== 'inline') continue;
    if (previewState.expandedNodeIds.has(node.id)) {
      lastTo = node.to;
      continue;
    }

    const html = renderHtmlForNode(previewState, node);
    builder.add(
      node.from,
      node.to,
      Decoration.replace({
        widget: new MathWidget(node, html, false),
        inclusive: false,
      })
    );

    lastTo = node.to;
  }

  return builder.finish();
}

function buildBlockSourceDecorations(state: EditorState): DecorationSet {
  const previewState = state.field(mathPreviewStateField);
  const builder = new RangeSetBuilder<Decoration>();
  let lastTo = -1;

  for (const node of previewState.nodes) {
    if (node.to > state.doc.length) continue;
    if (node.from < lastTo) continue;
    if (node.displayMode !== 'block') continue;
    if (previewState.expandedNodeIds.has(node.id)) {
      lastTo = node.to;
      continue;
    }

    builder.add(
      node.from,
      node.to,
      Decoration.mark({ class: 'cm-typst-hidden-source' })
    );
    builder.add(
      node.to,
      node.to,
      Decoration.widget({
        widget: new BlockSlotWidget(
          blockSpacerHeightPx(state, previewState, node)
        ),
        block: true,
        side: 1,
      })
    );
    lastTo = node.to;
  }

  return builder.finish();
}

interface BlockOverlayItem {
  nodeId: string;
  html: string;
  left: number;
  top: number;
  width: number;
  height: number;
  measuredHeight: number;
}

function coordsAtNodeBoundary(
  view: EditorView,
  pos: number,
  side: -1 | 1
): ReturnType<EditorView['coordsAtPos']> {
  return view.coordsAtPos(pos, side) ?? view.coordsAtPos(pos);
}

function measureBlockOverlayItems(
  view: EditorView,
  previewState: MathPreviewState
): BlockOverlayItem[] {
  const items: BlockOverlayItem[] = [];
  const scrollRect = view.scrollDOM.getBoundingClientRect();

  for (const node of previewState.nodes) {
    if (node.displayMode !== 'block') continue;
    if (previewState.expandedNodeIds.has(node.id)) continue;
    if (!isNodeVisible(view, node)) continue;

    const start = coordsAtNodeBoundary(view, node.from, 1);
    const end = coordsAtNodeBoundary(view, node.to, -1);
    if (start == null || end == null) continue;

    const measuredHeight =
      previewState.blockPreviewHeights.get(node.id) ??
      estimateBlockPreviewHeightPx(previewState, node);
    const sharedLine = blockNodeSharesLineWithText(view.state, node);
    const sourceHeight = Math.max(0, end.bottom - start.top);
    const anchorTop = sharedLine ? end.bottom : start.top;
    const top = Math.max(
      0,
      anchorTop - scrollRect.top + view.scrollDOM.scrollTop
    );
    items.push({
      nodeId: node.id,
      html: renderHtmlForNode(previewState, node),
      left: 0,
      top,
      width: view.scrollDOM.clientWidth,
      height: Math.max(
        measuredHeight,
        sharedLine ? measuredHeight : sourceHeight
      ),
      measuredHeight,
    });
  }

  return items;
}

function applyBlockOverlayItems(
  overlayRoot: HTMLDivElement,
  items: readonly BlockOverlayItem[]
): MeasuredBlockHeightUpdate[] {
  overlayRoot.replaceChildren();
  const measuredHeights: MeasuredBlockHeightUpdate[] = [];

  for (const item of items) {
    const element = document.createElement('div');
    element.className = 'cm-typst-block-overlay-item cm-typst-math-wrapper';
    element.setAttribute('aria-hidden', 'true');
    element.style.left = `${item.left}px`;
    element.style.top = `${item.top}px`;
    element.style.width = `${item.width}px`;
    element.style.minHeight = `${item.height}px`;
    element.innerHTML = item.html;
    overlayRoot.appendChild(element);
    const renderedHeight = Math.ceil(element.getBoundingClientRect().height);
    measuredHeights.push({
      nodeId: item.nodeId,
      heightPx: renderedHeight > 0 ? renderedHeight : item.measuredHeight,
    });
  }

  return measuredHeights;
}

function createBlockMathOverlayPlugin(): Extension {
  return ViewPlugin.fromClass(
    class {
      private readonly overlayRoot: HTMLDivElement;
      private readonly previousScrollPosition: string;
      private pendingMeasuredHeights: MeasuredBlockHeightUpdate[] = [];

      constructor(readonly view: EditorView) {
        this.overlayRoot = document.createElement('div');
        this.overlayRoot.className = 'cm-typst-block-overlay-root';
        this.previousScrollPosition = this.view.scrollDOM.style.position;

        if (
          window.getComputedStyle(this.view.scrollDOM).position === 'static'
        ) {
          this.view.scrollDOM.style.position = 'relative';
        }

        this.view.scrollDOM.appendChild(this.overlayRoot);
        this.render();
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.geometryChanged ||
          update.startState.field(mathPreviewStateField) !==
            update.state.field(mathPreviewStateField)
        ) {
          this.render();
        }
      }

      destroy() {
        this.overlayRoot.remove();
        this.view.scrollDOM.style.position = this.previousScrollPosition;
      }

      private render() {
        this.view.requestMeasure({
          read: (view) =>
            measureBlockOverlayItems(
              view,
              view.state.field(mathPreviewStateField)
            ),
          write: (items) => {
            this.pendingMeasuredHeights = applyBlockOverlayItems(
              this.overlayRoot,
              items
            );
          },
        });

        queueMicrotask(() => {
          if (!this.view.dom.isConnected) return;
          if (this.pendingMeasuredHeights.length === 0) return;

          const updates = this.pendingMeasuredHeights;
          this.pendingMeasuredHeights = [];
          this.view.dispatch({
            effects: setMeasuredBlockHeightsEffect.of(updates),
          });
        });
      }
    }
  );
}

function blockGeometrySignature(
  view: EditorView,
  node: MathNode
): string | null {
  const start = coordsAtNodeBoundary(view, node.from, 1);
  const end = coordsAtNodeBoundary(view, node.to, -1);
  if (start == null || end == null) return null;

  return [
    Math.round(start.top),
    Math.round(start.bottom),
    Math.round(end.top),
    Math.round(end.bottom),
  ].join(':');
}

function createExpansionBarrierPlugin(): Extension {
  return ViewPlugin.fromClass(
    class {
      private frame: number | null = null;
      private geometryByNodeId = new Map<string, string>();
      private trackedEpoch = -1;

      constructor(readonly view: EditorView) {
        this.requestCheck();
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.geometryChanged ||
          update.startState.field(mathPreviewStateField) !==
            update.state.field(mathPreviewStateField)
        ) {
          this.requestCheck();
        }
      }

      destroy() {
        if (this.frame != null) {
          window.cancelAnimationFrame(this.frame);
        }
      }

      private requestCheck() {
        if (this.frame != null) return;
        this.frame = window.requestAnimationFrame(() => {
          this.frame = null;
          this.checkBarrier();
        });
      }

      private checkBarrier() {
        const previewState = this.view.state.field(mathPreviewStateField);

        if (!previewState.expansionBarrierActive) {
          this.geometryByNodeId.clear();
          this.trackedEpoch = -1;
          return;
        }

        if (previewState.expansionEpoch !== this.trackedEpoch) {
          this.trackedEpoch = previewState.expansionEpoch;
          this.geometryByNodeId.clear();
        }

        const pendingNodeIds = [
          ...previewState.requestedExpandedBlockNodeIds,
        ].filter(
          (nodeId) => !previewState.materializedExpandedBlockNodeIds.has(nodeId)
        );

        if (pendingNodeIds.length === 0) {
          if (previewState.pendingSelection != null) {
            this.view.dispatch({
              selection: previewState.pendingSelection,
              effects: resolveExpansionBarrierEffect.of({
                epoch: previewState.expansionEpoch,
              }),
              annotations: bypassExpansionBarrierAnnotation.of(true),
              filter: false,
              scrollIntoView: true,
              userEvent: 'select',
            });
          }
          return;
        }

        const materializedNodeIds: string[] = [];
        let waitingForStability = false;

        for (const nodeId of pendingNodeIds) {
          const node = getNodeById(previewState.nodes, nodeId);
          if (node == null || node.displayMode !== 'block') continue;

          const signature = blockGeometrySignature(this.view, node);
          if (signature == null) {
            waitingForStability = true;
            continue;
          }

          if (this.geometryByNodeId.get(nodeId) === signature) {
            materializedNodeIds.push(nodeId);
            continue;
          }

          this.geometryByNodeId.set(nodeId, signature);
          waitingForStability = true;
        }

        if (materializedNodeIds.length > 0) {
          this.view.dispatch({
            effects: setMaterializedExpansionEffect.of({
              epoch: previewState.expansionEpoch,
              nodeIds: materializedNodeIds,
            }),
            annotations: bypassExpansionBarrierAnnotation.of(true),
            filter: false,
          });
          return;
        }

        if (waitingForStability) {
          this.requestCheck();
        }
      }
    }
  );
}

function createParseScheduler(api: MathPreviewEditorAPI): Extension {
  return ViewPlugin.fromClass(
    class {
      private timer: number | null = null;
      private parseSerial = 0;

      constructor(readonly view: EditorView) {
        this.scheduleParse();
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.scheduleParse();
        }
      }

      destroy() {
        if (this.timer != null) {
          window.clearTimeout(this.timer);
        }
      }

      private scheduleParse() {
        if (this.timer != null) {
          window.clearTimeout(this.timer);
        }

        const serial = ++this.parseSerial;
        const source = this.view.state.doc.toString();
        this.timer = window.setTimeout(async () => {
          try {
            const nodes = await api.analyze(source);
            if (serial !== this.parseSerial) return;
            if (this.view.state.doc.toString() !== source) return;
            this.view.dispatch({ effects: setParsedNodesEffect.of(nodes) });
          } catch (error) {
            console.error('Typst parse error:', error);
          }
        }, api.debounceMs ?? 100);
      }
    }
  );
}

function isNodeVisible(view: EditorView, node: MathNode): boolean {
  return view.visibleRanges.some(
    (range) => node.from < range.to && node.to > range.from
  );
}

function createRenderScheduler(api: MathPreviewEditorAPI): Extension {
  return ViewPlugin.fromClass(
    class {
      private pending = new Map<string, string>();
      private queued = new Map<string, string>();
      private active = new Map<string, string>();
      private activeCount = 0;
      private timer: number | null = null;
      private queue: Array<{
        nodeId: string;
        pendingKey: string;
        ticket: RenderTicket;
        source: string;
        isBlock: boolean;
        renderContext: TypstRenderContext;
      }> = [];

      constructor(readonly view: EditorView) {
        this.requestRender();
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.geometryChanged ||
          update.startState.field(mathPreviewStateField) !==
            update.state.field(mathPreviewStateField)
        ) {
          this.requestRender();
        }
      }

      destroy() {
        if (this.timer != null) {
          window.clearTimeout(this.timer);
        }
        this.pending.clear();
        this.queued.clear();
        this.active.clear();
        this.queue = [];
        this.activeCount = 0;
      }

      private requestRender() {
        if (this.timer != null) {
          return;
        }

        this.timer = window.setTimeout(() => {
          this.timer = null;
          if (!this.view.dom.isConnected) return;
          this.scheduleRender();
        }, 0);
      }

      private scheduleRender() {
        const previewState = this.view.state.field(mathPreviewStateField);
        const renderContext = measureEditorMetrics(this.view.dom);
        const contextHash = renderContextHash(renderContext);

        if (previewState.currentContextHash !== contextHash) {
          this.view.dispatch({ effects: setContextHashEffect.of(contextHash) });
          return;
        }

        for (const node of previewState.nodes) {
          if (!isNodeVisible(this.view, node)) continue;

          const renderRecord = previewState.renderRecords.get(node.id);
          if (
            renderRecord?.sourceHash === node.contentHash &&
            renderRecord?.contextHash === contextHash
          ) {
            continue;
          }

          const ticket: RenderTicket = {
            nodeId: node.id,
            docRevision: node.revision,
            sourceHash: node.contentHash,
            contextHash,
          };
          const pendingKey = JSON.stringify(ticket);

          if (
            this.pending.get(node.id) === pendingKey &&
            (this.queued.get(node.id) === pendingKey ||
              this.active.get(node.id) === pendingKey)
          ) {
            continue;
          }

          this.pending.set(node.id, pendingKey);
          this.queued.set(node.id, pendingKey);
          this.queue.push({
            nodeId: node.id,
            pendingKey,
            ticket,
            source: node.source,
            isBlock: node.displayMode === 'block',
            renderContext,
          });
        }

        this.flushQueue();
      }

      private flushQueue() {
        while (this.activeCount < 1 && this.queue.length > 0) {
          const nextTask = this.queue.shift();
          if (nextTask == null) return;

          if (this.queued.get(nextTask.nodeId) !== nextTask.pendingKey) {
            continue;
          }

          this.queued.delete(nextTask.nodeId);
          this.active.set(nextTask.nodeId, nextTask.pendingKey);
          this.activeCount += 1;

          api
            .renderMath(
              nextTask.source,
              nextTask.isBlock,
              nextTask.renderContext
            )
            .then((rendered) => {
              if (!this.view.dom.isConnected) return;
              if (this.pending.get(nextTask.nodeId) !== nextTask.pendingKey) {
                return;
              }
              this.pending.delete(nextTask.nodeId);

              this.view.dispatch({
                effects: setRenderedMathEffect.of([
                  { ticket: nextTask.ticket, rendered },
                ]),
              });
            })
            .catch((error) => {
              console.error('Typst render error:', error);
              if (this.pending.get(nextTask.nodeId) !== nextTask.pendingKey) {
                return;
              }
              this.pending.delete(nextTask.nodeId);
              this.view.dispatch({
                effects: setRenderedMathEffect.of([
                  {
                    ticket: nextTask.ticket,
                    error:
                      error instanceof Error ? error.message : 'Render error',
                  },
                ]),
              });
            })
            .finally(() => {
              if (this.active.get(nextTask.nodeId) === nextTask.pendingKey) {
                this.active.delete(nextTask.nodeId);
              }
              this.activeCount = Math.max(0, this.activeCount - 1);
              this.flushQueue();
            });
        }
      }
    }
  );
}

function createMathInteractionHandlers(): Extension {
  return EditorView.domEventHandlers({
    compositionstart(_event, _view) {
      return false;
    },
    compositionend(_event, _view) {
      return false;
    },
    keydown(_event, _view) {
      return false;
    },
  });
}

// Auto-pair `$` delimiter: inserts `$$` and places the cursor between them.
// Wraps an existing selection with `$...$` if one is active.
// Skips over an existing `$` if the cursor is immediately before one.
// Suppressed inside math editing islands and during IME composition.
// Multi-cursor aware: each range's post-change position accounts for prior insertions.
function createDollarAutoPairKeymap(): Extension {
  return keymap.of([
    {
      key: '$',
      run(view): boolean {
        const state = view.state;
        const previewState = state.field(mathPreviewStateField);
        const main = state.selection.main;
        const node = findMathNodeBySelection(
          previewState.nodes,
          main.from,
          main.to,
          { includeCaretBoundaries: true }
        );
        const isEditingVisibleMath =
          node != null &&
          (previewState.expandedNodeIds.has(node.id) ||
            previewState.viewStates.get(node.id)?.kind === 'editing-island');

        if (isEditingVisibleMath) {
          return false;
        }

        const result = computeDollarAutoPairEdits(
          state.doc,
          state.selection.ranges
        );

        view.dispatch({
          changes: result.changes,
          selection: EditorSelection.create(
            result.selectionRanges.map((sr) =>
              sr.anchor === sr.head
                ? EditorSelection.cursor(sr.anchor)
                : EditorSelection.range(sr.anchor, sr.head)
            ),
            state.selection.mainIndex
          ),
        });
        return true;
      },
    },
  ]);
}

// Module-level Decoration.mark instances for each math token type.
// Reusing these objects avoids allocations on every decoration rebuild.
const mathSourceMarkBase = Decoration.mark({ class: 'cm-typst-math-source' });
const mathSourceTokenMarks: Record<MathTokenType, Decoration> = {
  delimiter: Decoration.mark({
    class: 'cm-typst-math-source cm-typst-math-delimiter',
  }),
  ident: Decoration.mark({ class: 'cm-typst-math-source cm-typst-math-ident' }),
  number: Decoration.mark({
    class: 'cm-typst-math-source cm-typst-math-number',
  }),
  operator: Decoration.mark({
    class: 'cm-typst-math-source cm-typst-math-operator',
  }),
  accent: Decoration.mark({
    class: 'cm-typst-math-source cm-typst-math-accent',
  }),
  bracket: Decoration.mark({
    class: 'cm-typst-math-source cm-typst-math-bracket',
  }),
  hash: Decoration.mark({ class: 'cm-typst-math-source cm-typst-math-hash' }),
  string: Decoration.mark({
    class: 'cm-typst-math-source cm-typst-math-string',
  }),
};

// Build token-level mark decorations for all math source ranges that are
// currently visible as editable text (editing-island or selection-reveal).
//
// Uses a StateField so decorations cover the *entire document*, not just the
// visible viewport, giving consistent syntax highlighting page-wide.
//
// Each math node's source is tokenized with `tokenizeTypstMath`, and each
// token receives both the base `cm-typst-math-source` class (italic monospace
// font) and a token-specific class (e.g. `cm-typst-math-ident`, `…-number`).
// Character gaps between tokens also receive the base class, so the full
// $...$ range is styled uniformly.
function buildMathSourceHighlightDecorations(
  state: EditorState
): DecorationSet {
  const previewState = state.field(mathPreviewStateField);
  const builder = new RangeSetBuilder<Decoration>();

  for (const node of previewState.nodes) {
    if (node.to > state.doc.length) continue;

    const viewState = previewState.viewStates.get(node.id);
    const isSourceVisible =
      viewState?.kind === 'editing-island' ||
      previewState.expandedNodeIds.has(node.id);

    if (!isSourceVisible) continue;

    // Tokenize and emit non-overlapping marks covering the entire node range.
    const source = state.doc.sliceString(node.from, node.to);
    const tokens = tokenizeTypstMath(source, node.from);
    let lastPos = node.from;

    for (const token of tokens) {
      if (token.from > lastPos) {
        // Gap (whitespace / unrecognized chars): apply base font class only.
        builder.add(lastPos, token.from, mathSourceMarkBase);
      }
      builder.add(token.from, token.to, mathSourceTokenMarks[token.type]);
      lastPos = token.to;
    }

    // Trailing gap after last token.
    if (lastPos < node.to) {
      builder.add(lastPos, node.to, mathSourceMarkBase);
    }
  }

  return builder.finish();
}

export function typstRichMath(api: MathPreviewEditorAPI): Extension {
  const expansionBarrierFilter = EditorState.transactionFilter.of((tr) => {
    if (tr.annotation(bypassExpansionBarrierAnnotation) === true) {
      return tr;
    }
    if (tr.docChanged || !selectionChanged(tr)) {
      return tr;
    }

    const previewState = tr.startState.field(mathPreviewStateField);
    const requestedNodeIds = collectRequestedBlockExpandedNodeIds(
      previewState.nodes,
      tr.newSelection
    );

    if (
      allRequestedBlocksMaterialized(
        requestedNodeIds,
        previewState.materializedExpandedBlockNodeIds
      )
    ) {
      return tr;
    }

    return makeBlockedSelectionTransaction(tr, previewState, requestedNodeIds);
  });

  const expansionBarrierExtender = EditorState.transactionExtender.of((tr) => {
    if (tr.annotation(bypassExpansionBarrierAnnotation) === true) {
      return null;
    }
    if (tr.docChanged || !selectionChanged(tr)) {
      return null;
    }

    const previewState = tr.startState.field(mathPreviewStateField);
    if (!previewState.expansionBarrierActive) {
      return null;
    }

    const requestedNodeIds = collectRequestedBlockExpandedNodeIds(
      previewState.nodes,
      tr.newSelection
    );
    if (
      !allRequestedBlocksMaterialized(
        requestedNodeIds,
        previewState.materializedExpandedBlockNodeIds
      )
    ) {
      return null;
    }

    return {
      effects: resolveExpansionBarrierEffect.of({
        epoch: previewState.expansionEpoch,
      }),
    };
  });

  const blockMathDecorationsField = StateField.define<DecorationSet>({
    create(state) {
      return buildBlockSourceDecorations(state);
    },
    update(_value, tr) {
      return buildBlockSourceDecorations(tr.state);
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  const inlineMathPreviewPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildInlineMathDecorations(view.state);
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.startState.field(mathPreviewStateField) !==
            update.state.field(mathPreviewStateField)
        ) {
          this.decorations = buildInlineMathDecorations(update.state);
        }
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
    }
  );

  // Page-wide math source highlight: marks $...$ source ranges with
  // cm-typst-math-source when their source is visible (editing-island or
  // selection-reveal). Uses StateField so it covers the full document, not
  // just the visible viewport.
  const mathSourceHighlightField = StateField.define<DecorationSet>({
    create(state) {
      return buildMathSourceHighlightDecorations(state);
    },
    update(_value, tr) {
      return buildMathSourceHighlightDecorations(tr.state);
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  return [
    mathPreviewStateField,
    expansionBarrierFilter,
    expansionBarrierExtender,
    blockMathDecorationsField,
    createBlockMathOverlayPlugin(),
    createExpansionBarrierPlugin(),
    inlineMathPreviewPlugin,
    mathSourceHighlightField,
    createMathInteractionHandlers(),
    createDollarAutoPairKeymap(),
    createParseScheduler(api),
    createRenderScheduler(api),
  ];
}
