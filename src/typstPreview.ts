import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import {
  EditorSelection,
  EditorState,
  Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  collectSelectionRevealNodeIds,
  computeDocChangedNodes,
  DocRevision,
  findMathNodeBySelection,
  MathNode,
  MathArchivedEntry,
  MathSelectionSnapshot,
  MathNodeViewState,
  MathRenderRecord,
  reconcileMathNodes,
  RenderTicket,
  restoreArchivedEntry,
  shouldKeepEditingIsland,
  TypstAstNode,
} from './mathPreviewModel';

export type { TypstAstNode } from './mathPreviewModel';

export interface TypstParseAPI {
  parse(source: string): Promise<TypstAstNode[]>;
  renderMath: (
    snippet: string,
    isBlock: boolean,
    context: TypstRenderContext
  ) => Promise<string>;
  debounceMs?: number;
}

export interface TypstRenderContext {
  cssColor: string;
  fontSizePx: number;
}

interface RenderedMathUpdate {
  ticket: RenderTicket;
  html?: string;
  error?: string;
}

type MathIntent =
  | { type: 'enter'; nodeId: string; selection?: EditorSelection }
  | { type: 'leave'; nodeId: string }
  | { type: 'leave-current' };

interface MathPreviewState {
  docRevision: DocRevision;
  nextNodeOrdinal: number;
  nodes: MathNode[];
  viewStates: Map<string, MathNodeViewState>;
  renderRecords: Map<string, MathRenderRecord>;
  archivedEntries: Map<string, MathArchivedEntry>;
  editingNodeId: string | null;
  selectionRevealNodeIds: Set<string>;
  compositionNodeId: string | null;
  pendingCompositionExitNodeId: string | null;
  currentContextHash: string;
}

function createEmptyMathPreviewState(): MathPreviewState {
  return {
    docRevision: 0,
    nextNodeOrdinal: 1,
    nodes: [],
    viewStates: new Map(),
    renderRecords: new Map(),
    archivedEntries: new Map(),
    editingNodeId: null,
    selectionRevealNodeIds: new Set(),
    compositionNodeId: null,
    pendingCompositionExitNodeId: null,
    currentContextHash: '',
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

const setParsedNodesEffect = StateEffect.define<TypstAstNode[]>();
const setRenderedMathEffect = StateEffect.define<RenderedMathUpdate[]>();
const applyMathIntentEffect = StateEffect.define<MathIntent>();
const setContextHashEffect = StateEffect.define<string>();
const setCompositionStateEffect = StateEffect.define<{
  compositionNodeId?: string | null;
  pendingCompositionExitNodeId?: string | null;
}>();

function getNodeById(nodes: readonly MathNode[], nodeId: string | null): MathNode | null {
  if (nodeId == null) return null;
  return nodes.find((node) => node.id === nodeId) ?? null;
}

function getCollapsedViewState(node: MathNode): MathNodeViewState {
  return { kind: 'collapsed-preview', revision: node.revision };
}

function getStaleViewState(node: MathNode, previousHtml?: string): MathNodeViewState {
  return { kind: 'rendering-stale', revision: node.revision, previousHtml };
}

function getEditingViewState(
  node: MathNode,
  selection: EditorSelection | null,
  bias?: 'start' | 'end'
): MathNodeViewState {
  if (bias != null) {
    return { kind: 'editing-island', revision: node.revision, selectionBias: bias };
  }

  const main = selection?.main;
  if (main != null) {
    if (main.head <= node.from) {
      return { kind: 'editing-island', revision: node.revision, selectionBias: 'start' };
    }
    if (main.head >= node.to) {
      return { kind: 'editing-island', revision: node.revision, selectionBias: 'end' };
    }
  }

  return { kind: 'editing-island', revision: node.revision };
}

function getInteriorSelectionAnchor(
  node: MathNode,
  direction: 'forward' | 'backward' = 'forward'
): number {
  if (node.to - node.from <= 1) {
    return node.from;
  }

  return direction === 'forward' ? node.from + 1 : node.to - 1;
}

function toSelectionSnapshot(selection: EditorSelection): MathSelectionSnapshot {
  const main = selection.main;
  return {
    from: main.from,
    to: main.to,
    empty: main.empty,
    head: main.head,
  };
}

function toSelectionRangeSnapshots(selection: EditorSelection): MathSelectionSnapshot[] {
  return selection.ranges.map((range) => ({
    from: range.from,
    to: range.to,
    empty: range.empty,
    head: range.head,
  }));
}

function applyMathIntent(
  previewState: MathPreviewState,
  intent: MathIntent,
  fallbackSelection: EditorSelection
): MathPreviewState {
  if (intent.type === 'leave-current') {
    if (previewState.editingNodeId == null) return previewState;
    const currentNode = getNodeById(previewState.nodes, previewState.editingNodeId);
    if (currentNode == null) return { ...previewState, editingNodeId: null };

    const viewStates = new Map(previewState.viewStates);
    viewStates.set(currentNode.id, getCollapsedViewState(currentNode));
    return {
      ...previewState,
      viewStates,
      editingNodeId: null,
      pendingCompositionExitNodeId: null,
    };
  }

  const node = getNodeById(previewState.nodes, intent.nodeId);
  if (node == null) return previewState;

  const viewStates = new Map(previewState.viewStates);

  if (intent.type === 'leave') {
    viewStates.set(node.id, getCollapsedViewState(node));
    return {
      ...previewState,
      viewStates,
      editingNodeId: previewState.editingNodeId === node.id ? null : previewState.editingNodeId,
    };
  }

  if (previewState.editingNodeId != null && previewState.editingNodeId !== node.id) {
    const currentEditingNode = getNodeById(previewState.nodes, previewState.editingNodeId);
    if (currentEditingNode != null) {
      viewStates.set(currentEditingNode.id, getCollapsedViewState(currentEditingNode));
    }
  }

  viewStates.set(
    node.id,
    getEditingViewState(node, intent.selection ?? fallbackSelection)
  );

  return {
    ...previewState,
    viewStates,
    editingNodeId: node.id,
    pendingCompositionExitNodeId: null,
  };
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
  currentContextHash: string
): Pick<MathPreviewState, 'viewStates' | 'renderRecords' | 'editingNodeId'> {
  const nextViewStates = new Map<string, MathNodeViewState>();
  const nextRenderRecords = new Map<string, MathRenderRecord>();
  const selectionSnapshot = toSelectionSnapshot(selection);

  for (const node of nextNodes) {
    const previousViewState = previousState.viewStates.get(node.id);
    if (previousViewState?.kind === 'editing-island') {
      nextViewStates.set(node.id, { ...previousViewState, revision: node.revision });
    } else if (previousViewState?.kind === 'render-error') {
      nextViewStates.set(node.id, { ...previousViewState, revision: node.revision });
    } else {
      const archivedEntry = restoreArchivedEntry(previousState.archivedEntries, node);
      const previousHtml =
        previousState.renderRecords.get(node.id)?.html ?? archivedEntry?.renderRecord?.html;
      nextViewStates.set(node.id, getStaleViewState(node, previousHtml));

      if (
        archivedEntry?.viewState?.kind === 'editing-island' &&
        selectionSnapshot.from >= node.from &&
        selectionSnapshot.to <= node.to
      ) {
        nextViewStates.set(node.id, {
          ...archivedEntry.viewState,
          revision: node.revision,
        });
      } else if (archivedEntry?.viewState?.kind === 'render-error') {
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
      currentContextHash === '' || previousRenderRecord?.contextHash === currentContextHash;
    if (previousRenderRecord?.sourceHash === node.contentHash && contextMatches) {
      nextRenderRecords.set(node.id, previousRenderRecord);
      if (nextViewStates.get(node.id)?.kind !== 'editing-island') {
        nextViewStates.set(node.id, getCollapsedViewState(node));
      }
    }
  }

  const editingNode = getNodeById(nextNodes, previousState.editingNodeId);

  return {
    viewStates: nextViewStates,
    renderRecords: nextRenderRecords,
    editingNodeId: editingNode?.id ?? null,
  };
}

function transitionEditingIsland(
  previewState: MathPreviewState,
  selection: EditorSelection
): MathPreviewState {
  const selectionSnapshot = toSelectionSnapshot(selection);
  const selectionRangeSnapshots = toSelectionRangeSnapshots(selection);
  const selectionRevealNodeIds = collectSelectionRevealNodeIds(
    previewState.nodes,
    selectionRangeSnapshots,
    previewState.editingNodeId
  );
  const currentEditingNode = getNodeById(previewState.nodes, previewState.editingNodeId);

  if (selection.ranges.length > 1) {
    if (currentEditingNode == null) {
      if (
        selectionRevealNodeIds.size === previewState.selectionRevealNodeIds.size &&
        [...selectionRevealNodeIds].every((nodeId) =>
          previewState.selectionRevealNodeIds.has(nodeId)
        )
      ) {
        return previewState;
      }
      return {
        ...previewState,
        selectionRevealNodeIds,
      };
    }

    const viewStates = new Map(previewState.viewStates);
    viewStates.set(currentEditingNode.id, getCollapsedViewState(currentEditingNode));
    return {
      ...previewState,
      viewStates,
      editingNodeId: null,
      selectionRevealNodeIds,
      pendingCompositionExitNodeId: null,
    };
  }

  if (currentEditingNode != null) {
    const currentEditingState = previewState.viewStates.get(currentEditingNode.id);
    let staysActive = shouldKeepEditingIsland(
      currentEditingNode,
      selectionSnapshot,
      currentEditingState?.kind === 'editing-island'
        ? currentEditingState.selectionBias
        : undefined
    );

    if (
      !staysActive &&
      previewState.pendingCompositionExitNodeId === currentEditingNode.id
    ) {
      staysActive = true;
    }

    if (staysActive) {
      const viewStates = new Map(previewState.viewStates);
      viewStates.set(currentEditingNode.id, getEditingViewState(currentEditingNode, selection));
      return {
        ...previewState,
        viewStates,
        editingNodeId: currentEditingNode.id,
        selectionRevealNodeIds,
        pendingCompositionExitNodeId:
          previewState.pendingCompositionExitNodeId === currentEditingNode.id
            ? null
            : previewState.pendingCompositionExitNodeId,
      };
    }

    const viewStates = new Map(previewState.viewStates);
    viewStates.set(currentEditingNode.id, getCollapsedViewState(currentEditingNode));

    return {
      ...previewState,
      viewStates,
      editingNodeId: null,
      selectionRevealNodeIds,
      pendingCompositionExitNodeId: null,
    };
  }

  if (
    selectionRevealNodeIds.size !== previewState.selectionRevealNodeIds.size ||
    [...selectionRevealNodeIds].some((nodeId) => !previewState.selectionRevealNodeIds.has(nodeId))
  ) {
    if (selectionRevealNodeIds.size === 0 && previewState.selectionRevealNodeIds.size === 0) {
      return previewState;
    }
    return {
      ...previewState,
      selectionRevealNodeIds,
    };
  }

  return previewState;
}

function findNodeAtCaretBoundary(
  nodes: readonly MathNode[],
  pos: number,
  side: 'start' | 'end'
): MathNode | null {
  return (
    nodes.find((node) => (side === 'start' ? node.from === pos : node.to === pos)) ?? null
  );
}

function findNodeForDirectionalEntry(
  state: EditorState,
  nodes: readonly MathNode[],
  pos: number,
  direction: 'forward' | 'backward'
): { node: MathNode; anchor: number } | null {
  if (direction === 'forward') {
    for (const node of nodes) {
      if (node.from < pos) continue;
      const gap = state.doc.sliceString(pos, node.from);
      if (/^\s*$/.test(gap)) {
        return { node, anchor: getInteriorSelectionAnchor(node, 'forward') };
      }
      break;
    }
    return null;
  }

  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node.to > pos) continue;
    const gap = state.doc.sliceString(node.to, pos);
    if (/^\s*$/.test(gap)) {
      return { node, anchor: getInteriorSelectionAnchor(node, 'backward') };
    }
    break;
  }

  return null;
}

const mathPreviewStateField = StateField.define<MathPreviewState>({
  create() {
    return createEmptyMathPreviewState();
  },
  update(value, tr) {
    let nextState = value;

    if (tr.docChanged) {
      const docRevision = value.docRevision + 1;
      // Only remap existing nodes through the document changes — no heuristic scanning.
      // New or corrected node boundaries come exclusively from the Rust AST via
      // setParsedNodesEffect, eliminating the semantic divergence caused by the old
      // dollar-sign scanner (wrong boundaries for long formulas, one-sided delimiter
      // edits, and non-math dollar signs in plain text).
      // Remap existing nodes and unconditionally drop any whose delimiters
      // were corrupted.  Nodes with invalid source are dropped even if they
      // were previously `editing-island`: transitionEditingIsland (called
      // later in the same update) could otherwise collapse such a node to
      // `collapsed-preview` and render stale HTML over text like `x$` or
      // `$x` during the Rust AST debounce window.
      const mappedNodes = computeDocChangedNodes(
        value.nodes,
        tr.changes,
        tr.state.doc,
        docRevision
      );
      const nextViewStates = new Map<string, MathNodeViewState>();

      for (const node of mappedNodes) {
        const currentViewState = value.viewStates.get(node.id);
        if (currentViewState?.kind === 'editing-island') {
          nextViewStates.set(node.id, { ...currentViewState, revision: docRevision });
          continue;
        }

        const previousHtml = value.renderRecords.get(node.id)?.html;
        nextViewStates.set(node.id, getStaleViewState(node, previousHtml));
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
      };
    }

    for (const effect of tr.effects) {
      if (effect.is(setContextHashEffect)) {
        nextState = { ...nextState, currentContextHash: effect.value };
        continue;
      }

      if (effect.is(setCompositionStateEffect)) {
        nextState = {
          ...nextState,
          compositionNodeId:
            effect.value.compositionNodeId !== undefined
              ? effect.value.compositionNodeId
              : nextState.compositionNodeId,
          pendingCompositionExitNodeId:
            effect.value.pendingCompositionExitNodeId !== undefined
              ? effect.value.pendingCompositionExitNodeId
              : nextState.pendingCompositionExitNodeId,
        };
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
          nextState.currentContextHash
        );
        nextState = {
          ...nextState,
          nodes: reconciled.nodes,
          nextNodeOrdinal: reconciled.nextNodeOrdinal,
          archivedEntries,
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
          if (nextState.currentContextHash !== '' && update.ticket.contextHash !== nextState.currentContextHash) continue;
          if (nextState.viewStates.get(node.id)?.kind === 'editing-island') continue;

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

          if (update.html == null) continue;

          renderRecords.set(node.id, {
            nodeId: node.id,
            sourceHash: node.contentHash,
            contextHash: update.ticket.contextHash,
            html: update.html,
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

      if (effect.is(applyMathIntentEffect)) {
        nextState = applyMathIntent(nextState, effect.value, tr.state.selection);
      }
    }

    if (tr.docChanged || tr.selection) {
      nextState = transitionEditingIsland(nextState, tr.state.selection);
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

  toDOM(view: EditorView) {
    const element = document.createElement(this.isBlock ? 'div' : 'span');
    element.className = this.isBlock
      ? 'cm-typst-math-wrapper cm-typst-block-preview'
      : 'cm-typst-math-wrapper cm-typst-inline-preview';
    element.style.cursor = 'text';
    element.style.userSelect = 'none';
    element.innerHTML = this.html;

    element.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const anchor = getInteriorSelectionAnchor(this.node, 'forward');
      view.dispatch({
        selection: { anchor },
        effects: applyMathIntentEffect.of({
          type: 'enter',
          nodeId: this.node.id,
          selection: EditorSelection.single(anchor),
        }),
        scrollIntoView: true,
      });
      view.focus();
    });

    return element;
  }

  ignoreEvent() {
    return false;
  }
}

function placeholderHtml(isBlock: boolean): string {
  if (isBlock) {
    return '<div class="typst-display-math"><span style="color: inherit; font: inherit; opacity: 0.5;">...</span></div>';
  }

  return '<span class="typst-inline-math" style="color: inherit; font: inherit; opacity: 0.5;">...</span>';
}

function renderHtmlForNode(previewState: MathPreviewState, node: MathNode): string {
  const renderRecord = previewState.renderRecords.get(node.id);
  const viewState = previewState.viewStates.get(node.id);

  if (viewState?.kind === 'rendering-stale' && viewState.previousHtml != null) {
    return viewState.previousHtml;
  }

  if (viewState?.kind === 'render-error') {
    return `<span style="color: #ef4444; border: 1px dashed #ef4444; padding: 2px 4px;">${viewState.error}</span>`;
  }

  return renderRecord?.html ?? placeholderHtml(node.displayMode === 'block');
}

function buildMathDecorations(
  state: EditorState,
  mode: 'inline' | 'block'
): DecorationSet {
  const previewState = state.field(mathPreviewStateField);
  const builder = new RangeSetBuilder<Decoration>();
  let lastTo = -1;

  for (const node of previewState.nodes) {
    if (node.to > state.doc.length) continue;
    if (node.from < lastTo) continue;
    if (node.displayMode !== mode) continue;

    const viewState = previewState.viewStates.get(node.id);
    if (
      viewState?.kind === 'editing-island' ||
      previewState.selectionRevealNodeIds.has(node.id)
    ) {
      lastTo = node.to;
      continue;
    }

    const html = renderHtmlForNode(previewState, node);

    if (node.displayMode === 'block') {
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new MathWidget(node, html, true),
          block: true,
          inclusive: false,
        })
      );
    } else {
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new MathWidget(node, html, false),
          inclusive: false,
        })
      );
    }

    lastTo = node.to;
  }

  return builder.finish();
}

function createParseScheduler(api: TypstParseAPI): Extension {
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
            const nodes = await api.parse(source);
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
  return view.visibleRanges.some((range) => node.from < range.to && node.to > range.from);
}

function createRenderScheduler(api: TypstParseAPI): Extension {
  return ViewPlugin.fromClass(
    class {
      private pending = new Map<string, string>();
      private timer: number | null = null;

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
      }

      private requestRender() {
        if (this.timer != null) {
          return;
        }

        // Run outside CodeMirror's active update cycle because this path may dispatch effects.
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
          if (previewState.viewStates.get(node.id)?.kind === 'editing-island') continue;

          const renderRecord = previewState.renderRecords.get(node.id);
          if (renderRecord?.sourceHash === node.contentHash && renderRecord?.contextHash === contextHash) continue;

          const ticket: RenderTicket = {
            nodeId: node.id,
            docRevision: node.revision,
            sourceHash: node.contentHash,
            contextHash,
          };
          const pendingKey = JSON.stringify(ticket);

          if (this.pending.get(node.id) === pendingKey) continue;
          this.pending.set(node.id, pendingKey);

          api
            .renderMath(node.source, node.displayMode === 'block', renderContext)
            .then((html) => {
              if (!this.view.dom.isConnected) return;
              if (this.pending.get(node.id) !== pendingKey) return;
              this.pending.delete(node.id);

              this.view.dispatch({
                effects: setRenderedMathEffect.of([{ ticket, html }]),
              });
            })
            .catch((error) => {
              console.error('Typst render error:', error);
              if (this.pending.get(node.id) !== pendingKey) return;
              this.pending.delete(node.id);
              this.view.dispatch({
                effects: setRenderedMathEffect.of([
                  { ticket, error: error instanceof Error ? error.message : 'Render error' },
                ]),
              });
            });
        }
      }
    }
  );
}

function createMathInteractionHandlers(): Extension {
  return EditorView.domEventHandlers({
    compositionstart(_event, view) {
      const previewState = view.state.field(mathPreviewStateField);
      const main = view.state.selection.main;
      const node = findMathNodeBySelection(previewState.nodes, main.from, main.to, {
        includeCaretBoundaries: true,
      });
      if (node == null) return false;

      view.dispatch({
        effects: [
          setCompositionStateEffect.of({
            compositionNodeId: node.id,
            pendingCompositionExitNodeId: null,
          }),
          applyMathIntentEffect.of({
            type: 'enter',
            nodeId: node.id,
            selection: view.state.selection,
          }),
        ],
      });
      return false;
    },
    compositionend(_event, view) {
      const previewState = view.state.field(mathPreviewStateField);
      const nodeId = previewState.compositionNodeId ?? previewState.editingNodeId;
      if (nodeId == null) return false;

      view.dispatch({
        effects: applyMathIntentEffect.of({
          type: 'enter',
          nodeId,
          selection: view.state.selection,
        }),
      });
      view.dispatch({
        effects: setCompositionStateEffect.of({
          compositionNodeId: null,
          pendingCompositionExitNodeId: nodeId,
        }),
      });
      return false;
    },
    keydown(event, view) {
      const previewState = view.state.field(mathPreviewStateField);
      const main = view.state.selection.main;
      if (main.empty && previewState.editingNodeId == null) {
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          const boundaryNode = findNodeAtCaretBoundary(previewState.nodes, main.head, 'start');
          const entry =
            boundaryNode != null
              ? {
                  node: boundaryNode,
                  anchor: getInteriorSelectionAnchor(boundaryNode, 'forward'),
                }
              : findNodeForDirectionalEntry(
                  view.state,
                  previewState.nodes,
                  main.head,
                  'forward'
                );
          if (entry != null) {
            event.preventDefault();
            view.dispatch({
              selection: { anchor: entry.anchor },
              effects: applyMathIntentEffect.of({
                type: 'enter',
                nodeId: entry.node.id,
                selection: EditorSelection.single(entry.anchor),
              }),
              scrollIntoView: true,
            });
            return true;
          }
        }

        if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          const boundaryNode = findNodeAtCaretBoundary(previewState.nodes, main.head, 'end');
          const entry =
            boundaryNode != null
              ? {
                  node: boundaryNode,
                  anchor: getInteriorSelectionAnchor(boundaryNode, 'backward'),
                }
              : findNodeForDirectionalEntry(
                  view.state,
                  previewState.nodes,
                  main.head,
                  'backward'
                );
          if (entry != null) {
            event.preventDefault();
            view.dispatch({
              selection: { anchor: entry.anchor },
              effects: applyMathIntentEffect.of({
                type: 'enter',
                nodeId: entry.node.id,
                selection: EditorSelection.single(entry.anchor),
              }),
              scrollIntoView: true,
            });
            return true;
          }
        }
      }

      const editingNode = getNodeById(previewState.nodes, previewState.editingNodeId);
      if (editingNode == null) return false;

      if (event.key === 'Escape') {
        event.preventDefault();
        view.dispatch({
          effects: applyMathIntentEffect.of({ type: 'leave-current' }),
        });
        return true;
      }

      return false;
    },
  });
}

export function typstRichMath(api: TypstParseAPI): Extension {
  const blockMathDecorationsField = StateField.define<DecorationSet>({
    create(state) {
      return buildMathDecorations(state, 'block');
    },
    update(_value, tr) {
      return buildMathDecorations(tr.state, 'block');
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  const inlineMathPreviewPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildMathDecorations(view.state, 'inline');
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.startState.field(mathPreviewStateField) !==
            update.state.field(mathPreviewStateField)
        ) {
          this.decorations = buildMathDecorations(update.state, 'inline');
        }
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
    }
  );

  return [
    mathPreviewStateField,
    blockMathDecorationsField,
    inlineMathPreviewPlugin,
    createMathInteractionHandlers(),
    createParseScheduler(api),
    createRenderScheduler(api),
  ];
}
