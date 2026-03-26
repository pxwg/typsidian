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
  computeDocChangedNodes,
  DocRevision,
  MathNode,
  MathArchivedEntry,
  MathNodeViewState,
  MathRenderRecord,
  reconcileMathNodes,
  RenderTicket,
  restoreArchivedEntry,
  selectionTouchesNode,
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

interface MathPreviewState {
  docRevision: DocRevision;
  nextNodeOrdinal: number;
  nodes: MathNode[];
  viewStates: Map<string, MathNodeViewState>;
  renderRecords: Map<string, MathRenderRecord>;
  archivedEntries: Map<string, MathArchivedEntry>;
  expandedNodeIds: Set<string>;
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
    expandedNodeIds: new Set(),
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
const setContextHashEffect = StateEffect.define<string>();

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
  previousHtml?: string
): MathNodeViewState {
  return { kind: 'rendering-stale', revision: node.revision, previousHtml };
}

function getExpandedViewState(node: MathNode): MathNodeViewState {
  return { kind: 'editing-island', revision: node.revision };
}

function collectExpandedNodeIds(
  nodes: readonly MathNode[],
  selection: EditorSelection
): Set<string> {
  const expanded = new Set<string>();

  for (const node of nodes) {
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
  currentContextHash: string
): Pick<MathPreviewState, 'viewStates' | 'renderRecords' | 'expandedNodeIds'> {
  const nextViewStates = new Map<string, MathNodeViewState>();
  const nextRenderRecords = new Map<string, MathRenderRecord>();
  const expandedNodeIds = collectExpandedNodeIds(nextNodes, selection);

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
      const previousHtml =
        previousState.renderRecords.get(node.id)?.html ??
        archivedEntry?.renderRecord?.html;
      nextViewStates.set(node.id, getStaleViewState(node, previousHtml));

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
  const expandedNodeIds = collectExpandedNodeIds(previewState.nodes, selection);
  const sameExpandedSet =
    expandedNodeIds.size === previewState.expandedNodeIds.size &&
    [...expandedNodeIds].every((nodeId) =>
      previewState.expandedNodeIds.has(nodeId)
    );

  if (sameExpandedSet) {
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
      viewStates.set(node.id, getStaleViewState(node, renderRecord?.html));
    }
  }

  return {
    ...previewState,
    viewStates,
    expandedNodeIds,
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
      const nextExpandedNodeIds = collectExpandedNodeIds(
        mappedNodes,
        tr.state.selection
      );
      const nextViewStates = new Map<string, MathNodeViewState>();

      for (const node of mappedNodes) {
        if (nextExpandedNodeIds.has(node.id)) {
          nextViewStates.set(node.id, getExpandedViewState(node));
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
        expandedNodeIds: nextExpandedNodeIds,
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

function renderHtmlForNode(
  previewState: MathPreviewState,
  node: MathNode
): string {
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
  const html = renderHtmlForNode(previewState, node);
  const fontSizePx = currentFontSizePx(previewState) ?? 16;
  const svgStyleHeightMatch = html.match(/height:\s*([0-9.]+)em\b/);

  if (svgStyleHeightMatch != null) {
    const heightEm = Number.parseFloat(svgStyleHeightMatch[1]);
    if (Number.isFinite(heightEm) && heightEm > 0) {
      return Math.max(fontSizePx * 1.5, heightEm * fontSizePx);
    }
  }

  return fontSizePx * 1.5;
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
    if (blockNodeSharesLineWithText(state, node)) {
      builder.add(
        node.to,
        node.to,
        Decoration.widget({
          widget: new BlockSlotWidget(
            estimateBlockPreviewHeightPx(previewState, node)
          ),
          block: true,
          side: 1,
        })
      );
    }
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

    const anchorTop = blockNodeSharesLineWithText(view.state, node)
      ? end.bottom
      : start.top;
    const top = Math.max(
      0,
      anchorTop - scrollRect.top + view.scrollDOM.scrollTop
    );
    const bottom = Math.max(
      top,
      end.bottom - scrollRect.top + view.scrollDOM.scrollTop
    );
    items.push({
      nodeId: node.id,
      html: renderHtmlForNode(previewState, node),
      left: 0,
      top,
      width: view.scrollDOM.clientWidth,
      height: Math.max(bottom - top, start.bottom - start.top),
    });
  }

  return items;
}

function applyBlockOverlayItems(
  overlayRoot: HTMLDivElement,
  items: readonly BlockOverlayItem[]
) {
  overlayRoot.replaceChildren();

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
  }
}

function createBlockMathOverlayPlugin(): Extension {
  return ViewPlugin.fromClass(
    class {
      private readonly overlayRoot: HTMLDivElement;
      private readonly previousScrollPosition: string;

      constructor(readonly view: EditorView) {
        this.overlayRoot = document.createElement('div');
        this.overlayRoot.className = 'cm-typst-block-overlay-root';
        this.previousScrollPosition = this.view.scrollDOM.style.position;

        if (window.getComputedStyle(this.view.scrollDOM).position === 'static') {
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
          read: (view) => measureBlockOverlayItems(view, view.state.field(mathPreviewStateField)),
          write: (items) => applyBlockOverlayItems(this.overlayRoot, items),
        });
      }
    }
  );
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
  return view.visibleRanges.some(
    (range) => node.from < range.to && node.to > range.from
  );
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

          if (this.pending.get(node.id) === pendingKey) continue;
          this.pending.set(node.id, pendingKey);

          api
            .renderMath(
              node.source,
              node.displayMode === 'block',
              renderContext
            )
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
                  {
                    ticket,
                    error:
                      error instanceof Error ? error.message : 'Render error',
                  },
                ]),
              });
            });
        }
      }
    }
  );
}

export function typstRichMath(api: TypstParseAPI): Extension {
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

  return [
    mathPreviewStateField,
    blockMathDecorationsField,
    createBlockMathOverlayPlugin(),
    inlineMathPreviewPlugin,
    createParseScheduler(api),
    createRenderScheduler(api),
  ];
}
