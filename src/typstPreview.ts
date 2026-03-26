import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  WidgetType,
  ViewUpdate,
} from '@codemirror/view';
import {
  EditorState,
  Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from '@codemirror/state';

export interface TypstAstNode {
  id: string;
  type: string;
  from: number;
  to: number;
  snippet: string;
  is_block: boolean;
}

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

interface RenderedMathEntry {
  key: string;
  html: string;
}

interface RenderedMathUpdate {
  nodeId: string;
  key: string;
  html: string;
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

const setParsedNodesEffect = StateEffect.define<TypstAstNode[]>();
const setRenderedMathEffect = StateEffect.define<RenderedMathUpdate[]>();

const typstNodesField = StateField.define<TypstAstNode[]>({
  create() {
    return [];
  },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setParsedNodesEffect)) return e.value;
    }
    if (!tr.docChanged) return value;

    const mapped: TypstAstNode[] = [];
    for (const node of value) {
      let dominated = false;
      tr.changes.iterChangedRanges((fromA, toA) => {
        if (fromA < node.to && toA > node.from) dominated = true;
      });
      if (dominated) continue;

      const newFrom = tr.changes.mapPos(node.from, 1);
      const newTo = tr.changes.mapPos(node.to, -1);
      if (newFrom >= newTo || newTo > tr.state.doc.length) continue;

      mapped.push({ ...node, from: newFrom, to: newTo });
    }
    return mapped;
  },
});

const renderedMathField = StateField.define<Map<string, RenderedMathEntry>>({
  create() {
    return new Map();
  },
  update(value, tr) {
    let next = value;

    for (const e of tr.effects) {
      if (e.is(setParsedNodesEffect)) {
        const activeIds = new Set(e.value.map((node) => node.id));
        next = new Map(
          [...next].filter(([nodeId]) => activeIds.has(nodeId))
        );
      }
    }

    for (const e of tr.effects) {
      if (e.is(setRenderedMathEffect)) {
        if (next === value) next = new Map(next);
        for (const update of e.value) {
          next.set(update.nodeId, {
            key: update.key,
            html: update.html,
          });
        }
      }
    }

    return next;
  },
});

function findActiveMathNode(
  state: EditorState,
  nodes: readonly TypstAstNode[],
  preferredId: string | null
): string | null {
  const main = state.selection.main;

  const matchesSelection = (node: TypstAstNode) => {
    if (main.empty) {
      return main.head >= node.from && main.head <= node.to;
    }
    return main.from >= node.from && main.to <= node.to;
  };

  if (preferredId != null) {
    const preferred = nodes.find((node) => node.id === preferredId);
    if (preferred && matchesSelection(preferred)) return preferred.id;
  }

  const matched = nodes.find(matchesSelection);
  return matched?.id ?? null;
}

const activeMathNodeField = StateField.define<string | null>({
  create(state) {
    const nodes = state.field(typstNodesField, false) ?? [];
    return findActiveMathNode(state, nodes, null);
  },
  update(value, tr) {
    const nodes = tr.state.field(typstNodesField, false) ?? [];
    return findActiveMathNode(tr.state, nodes, value);
  },
});

class MathWidget extends WidgetType {
  constructor(
    readonly node: TypstAstNode,
    readonly isMultiLine: boolean,
    readonly html: string
  ) {
    super();
  }

  eq(other: MathWidget) {
    return (
      this.node.snippet === other.node.snippet &&
      this.isMultiLine === other.isMultiLine &&
      this.html === other.html
    );
  }

  toDOM(view: EditorView) {
    const el = document.createElement(this.isMultiLine ? 'div' : 'span');
    el.className = 'cm-typst-math-wrapper';
    el.style.display = this.isMultiLine ? 'block' : 'inline-block';
    el.style.cursor = 'text';
    el.style.userSelect = 'none';
    if (!this.isMultiLine) {
      el.dataset.inlineMath = 'true';
    }

    if (this.isMultiLine) {
      el.style.margin = '0';
      el.style.textAlign = 'center';
    } else {
      el.style.margin = '0 2px';
    }
    el.innerHTML = this.html;

    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({
        selection: { anchor: pos },
        scrollIntoView: true,
      });
      view.focus();
    });

    return el;
  }

  coordsAt(dom: HTMLElement, _pos: number, side: number) {
    if (this.isMultiLine) return null;

    const box = dom.querySelector<HTMLElement>('.typst-inline-math') ?? dom;
    const rect = box.getBoundingClientRect();
    const x = side < 0 ? rect.left : rect.right;

    return {
      left: x,
      right: x,
      top: rect.top,
      bottom: rect.bottom,
    };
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

function makeRenderKey(
  node: TypstAstNode,
  isBlock: boolean,
  context: TypstRenderContext
): string {
  return [
    isBlock ? 'block' : 'inline',
    context.cssColor,
    Number(context.fontSizePx.toFixed(3)),
    node.snippet,
  ].join(':');
}

function isBlockMathNode(state: EditorState, node: TypstAstNode): boolean {
  const startLine = state.doc.lineAt(node.from);
  const endLine = state.doc.lineAt(node.to);
  return startLine.number !== endLine.number || node.is_block;
}

function isNodeInEditMode(state: EditorState, node: TypstAstNode): boolean {
  return state.field(activeMathNodeField, false) === node.id;
}

function buildMathDecorations(
  state: EditorState,
  mode: 'inline' | 'block'
): DecorationSet {
  const nodes = state.field(typstNodesField, false) ?? [];
  const renderedMath = state.field(renderedMathField, false);
  const builder = new RangeSetBuilder<Decoration>();
  let lastTo = -1;

  const sortedNodes = [...nodes].sort((a, b) => a.from - b.from);

  for (const node of sortedNodes) {
    if (node.to > state.doc.length) continue;
    if (node.from < lastTo) continue;
    if (isNodeInEditMode(state, node)) {
      lastTo = node.to;
      continue;
    }

    const isBlock = isBlockMathNode(state, node);
    if (mode === 'block' ? !isBlock : isBlock) {
      lastTo = node.to;
      continue;
    }

    if (isBlock) {
      const html =
        renderedMath?.get(node.id)?.html ?? placeholderHtml(true);
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new MathWidget(node, true, html),
          block: true,
          inclusive: false,
        })
      );
    } else {
      const html =
        renderedMath?.get(node.id)?.html ?? placeholderHtml(false);
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new MathWidget(node, false, html),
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
        if (update.docChanged) this.scheduleParse();
      }
      destroy() {
        if (this.timer != null) window.clearTimeout(this.timer);
      }
      private scheduleParse() {
        if (this.timer != null) window.clearTimeout(this.timer);
        const serial = ++this.parseSerial;
        const source = this.view.state.doc.toString();
        this.timer = window.setTimeout(async () => {
          try {
            const nodes = await api.parse(source);
            if (serial !== this.parseSerial) return;
            if (this.view.state.doc.toString() === source) {
              this.view.dispatch({ effects: setParsedNodesEffect.of(nodes) });
            }
          } catch (error) {
            console.error('Typst parse error:', error);
          }
        }, api.debounceMs ?? 100);
      }
    }
  );
}

function createRenderScheduler(api: TypstParseAPI): Extension {
  return ViewPlugin.fromClass(
    class {
      private pending = new Map<string, string>();

      constructor(readonly view: EditorView) {
        this.scheduleRender();
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.geometryChanged ||
          update.startState.field(typstNodesField, false) !==
            update.state.field(typstNodesField, false) ||
          update.startState.field(renderedMathField) !==
            update.state.field(renderedMathField)
        ) {
          this.scheduleRender();
        }
      }

      destroy() {
        this.pending.clear();
      }

      private scheduleRender() {
        const state = this.view.state;
        const nodes = state.field(typstNodesField, false) ?? [];
        const renderedMath = state.field(renderedMathField);
        const renderContext = measureEditorMetrics(this.view.dom);

        for (const node of nodes) {
          if (isNodeInEditMode(state, node)) continue;

          const isBlock = isBlockMathNode(state, node);
          const key = makeRenderKey(node, isBlock, renderContext);
          const rendered = renderedMath.get(node.id);

          if (rendered?.key === key) continue;
          if (this.pending.get(node.id) === key) continue;

          this.pending.set(node.id, key);

          api
            .renderMath(node.snippet, isBlock, renderContext)
            .then((html) => {
              if (!this.view.dom.isConnected) return;
              if (this.pending.get(node.id) !== key) return;
              this.pending.delete(node.id);

              const currentNodes =
                this.view.state.field(typstNodesField, false) ?? [];
              if (!currentNodes.some((current) => current.id === node.id)) return;

              this.view.dispatch({
                effects: setRenderedMathEffect.of([
                  { nodeId: node.id, key, html },
                ]),
              });
            })
            .catch((error) => {
              console.error('Typst render error:', error);
              if (this.pending.get(node.id) !== key) return;
              this.pending.delete(node.id);
            });
        }
      }
    }
  );
}

export function typstRichMath(api: TypstParseAPI): Extension {
  const blockMathDecorationsField = StateField.define<DecorationSet>({
    create(state) {
      return buildMathDecorations(state, 'block');
    },
    update(_decos, tr) {
      return buildMathDecorations(tr.state, 'block');
    },
    provide: (field) => [
      EditorView.decorations.from(field),
      EditorView.atomicRanges.of((view) => view.state.field(field)),
    ],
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
          update.startState.field(typstNodesField, false) !==
            update.state.field(typstNodesField, false)
        ) {
          this.decorations = buildMathDecorations(
            update.state,
            'inline'
          );
        }
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
      provide: (plugin) =>
        EditorView.atomicRanges.of(
          (view) => view.plugin(plugin)?.decorations ?? Decoration.none
        ),
    }
  );

  return [
    typstNodesField,
    renderedMathField,
    activeMathNodeField,
    blockMathDecorationsField,
    inlineMathPreviewPlugin,
    createParseScheduler(api),
    createRenderScheduler(api),
  ];
}
