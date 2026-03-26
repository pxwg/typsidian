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

function requestLayoutRefresh(view: EditorView) {
  requestAnimationFrame(() => {
    if (view.dom.isConnected) {
      view.requestMeasure();
    }
  });
}

const setParsedNodesEffect = StateEffect.define<TypstAstNode[]>();

const typstNodesField = StateField.define<TypstAstNode[]>({
  create() {
    return [];
  },
  update(value, tr) {
    if (tr.docChanged) return [];
    for (const e of tr.effects) {
      if (e.is(setParsedNodesEffect)) return e.value;
    }
    return value;
  },
});

class MathWidget extends WidgetType {
  constructor(
    readonly node: TypstAstNode,
    readonly isMultiLine: boolean,
    readonly api: TypstParseAPI
  ) {
    super();
  }

  eq(other: MathWidget) {
    return (
      this.node.snippet === other.node.snippet &&
      this.isMultiLine === other.isMultiLine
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
      el.style.margin = '8px 0';
      el.style.minHeight = '40px';
      el.style.textAlign = 'center';
    } else {
      el.style.margin = '0 2px';
    }

    el.innerHTML = `<span style="color: inherit; font: inherit; opacity: 0.5;">...</span>`;
    requestLayoutRefresh(view);
    requestAnimationFrame(() => {
      if (!el.isConnected) return;

      const renderContext = measureEditorMetrics(el);
      el.innerHTML = `<span style="color: ${renderContext.cssColor}; font-family: monospace; opacity: 0.5;">...</span>`;

      this.api
        .renderMath(this.node.snippet, this.isMultiLine, renderContext)
        .then((svgString) => {
          if (!el.isConnected) return;
          el.innerHTML = svgString;
          requestLayoutRefresh(view);
        })
        .catch(() => {
          if (!el.isConnected) return;
          el.innerHTML = `<span style="color: red;">Error</span>`;
          requestLayoutRefresh(view);
        });
    });

    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      view.dispatch({
        selection: { anchor: this.node.from },
        scrollIntoView: true,
      });
      view.focus();
    });

    return el;
  }

  ignoreEvent() {
    return false;
  }
}

function buildDecorations(
  state: EditorState,
  api: TypstParseAPI
): DecorationSet {
  const nodes = state.field(typstNodesField, false) ?? [];
  const builder = new RangeSetBuilder<Decoration>();
  let lastTo = -1;

  const sortedNodes = [...nodes].sort((a, b) => a.from - b.from);

  for (const node of sortedNodes) {
    if (node.to > state.doc.length) continue;
    if (node.from < lastTo) continue;

    let isActive = false;
    for (const sel of state.selection.ranges) {
      // 只要光标碰到边缘或进入内部，立刻唤醒源码
      if (sel.from <= node.to && sel.to >= node.from) {
        isActive = true;
        break;
      }
    }

    if (isActive) {
      lastTo = node.to;
      continue;
    }

    const startLine = state.doc.lineAt(node.from);
    const endLine = state.doc.lineAt(node.to);
    const isMultiLine = startLine.number !== endLine.number || node.is_block;

    if (isMultiLine) {
      // 🌟 修复核心：不再分离 Widget 和 Replace，而是告诉 CM6 整个替换区间就是一个 Block！
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new MathWidget(node, true, api),
          block: true, // <--- 这是消除穿透 Bug 的定海神针
        })
      );
    } else {
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new MathWidget(node, false, api),
        })
      );
    }

    lastTo = node.to;
  }

  return builder.finish();
}

const cursorJumpFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || tr.docChanged || tr.isUserEvent('pointer')) return tr;

  const oldHead = tr.startState.selection.main.head;
  const newHead = tr.selection.main.head;
  if (oldHead === newHead) return tr;

  const nodes = tr.startState.field(typstNodesField, false) ?? [];

  // 向上移动 (↑)
  if (oldHead > newHead) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      const startLine = tr.startState.doc.lineAt(node.from);
      const endLine = tr.startState.doc.lineAt(node.to);
      const isBlockLike = node.is_block || startLine.number !== endLine.number;
      if (!isBlockLike) continue;
      if (oldHead > node.to && newHead <= node.from) {
        return [tr, { selection: { anchor: node.to } }];
      }
    }
  }
  else if (oldHead < newHead) {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const startLine = tr.startState.doc.lineAt(node.from);
      const endLine = tr.startState.doc.lineAt(node.to);
      const isBlockLike = node.is_block || startLine.number !== endLine.number;
      if (!isBlockLike) continue;
      if (oldHead < node.from && newHead >= node.to) {
        return [tr, { selection: { anchor: node.from } }];
      }
    }
  }
  return tr;
});

type LineSpacing = {
  line: HTMLElement;
  gutters: HTMLElement[];
  top: number;
  bottom: number;
};

function measureInlineMathLineSpacing(view: EditorView): LineSpacing[] {
  const lineSpacing = new Map<HTMLElement, LineSpacing>();
  const lineElements = view.contentDOM.querySelectorAll<HTMLElement>('.cm-line');
  const gutterTrack = new Map<HTMLElement, HTMLElement[]>();

  const gutterWrappers = view.scrollDOM.querySelectorAll<HTMLElement>('.cm-gutter');
  for (const gutter of gutterWrappers) {
    const gutterElements = gutter.querySelectorAll<HTMLElement>('.cm-gutterElement');
    gutterElements.forEach((element, index) => {
      const line = lineElements[index];
      if (!line) return;
      const entries = gutterTrack.get(line) ?? [];
      entries.push(element);
      gutterTrack.set(line, entries);
    });
  }

  for (const line of lineElements) {
    lineSpacing.set(line, {
      line,
      gutters: gutterTrack.get(line) ?? [],
      top: 0,
      bottom: 0,
    });
  }

  const inlineWidgets =
    view.contentDOM.querySelectorAll<HTMLElement>('.cm-typst-math-wrapper[data-inline-math="true"]');

  for (const widget of inlineWidgets) {
    const line = widget.closest('.cm-line');
    if (!(line instanceof HTMLElement)) continue;

    const lineRect = line.getBoundingClientRect();
    const widgetBox =
      widget.querySelector<HTMLElement>('.typst-inline-math') ?? widget;
    const widgetRect = widgetBox.getBoundingClientRect();
    const currentStyle = window.getComputedStyle(line);
    const currentTop = parseCssPixelValue(currentStyle.paddingTop, 0);
    const currentBottom = parseCssPixelValue(currentStyle.paddingBottom, 0);

    const spacing = lineSpacing.get(line) ?? { line, gutters: [], top: 0, bottom: 0 };
    spacing.top = Math.max(
      spacing.top,
      currentTop + Math.max(0, lineRect.top - widgetRect.top)
    );
    spacing.bottom = Math.max(
      spacing.bottom,
      currentBottom + Math.max(0, widgetRect.bottom - lineRect.bottom)
    );
    lineSpacing.set(line, spacing);
  }

  return [...lineSpacing.values()];
}

function applyInlineMathLineSpacing(spacing: LineSpacing[]): boolean {
  let changed = false;

  for (const { line, gutters, top, bottom } of spacing) {
    const nextTop = top > 0 ? `${Math.ceil(top)}px` : '';
    const nextBottom = bottom > 0 ? `${Math.ceil(bottom)}px` : '';

    if (line.style.paddingTop !== nextTop) {
      line.style.paddingTop = nextTop;
      changed = true;
    }

    if (line.style.paddingBottom !== nextBottom) {
      line.style.paddingBottom = nextBottom;
      changed = true;
    }

    for (const gutter of gutters) {
      if (gutter.style.paddingTop !== nextTop) {
        gutter.style.paddingTop = nextTop;
        changed = true;
      }

      if (gutter.style.paddingBottom !== nextBottom) {
        gutter.style.paddingBottom = nextBottom;
        changed = true;
      }
    }
  }

  return changed;
}

function createInlineMathLayoutPlugin(): Extension {
  return ViewPlugin.fromClass(
    class {
      private measureScheduled = false;

      constructor(readonly view: EditorView) {
        this.scheduleMeasure();
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.geometryChanged
        ) {
          this.scheduleMeasure();
        }
      }

      private scheduleMeasure() {
        if (this.measureScheduled) return;
        this.measureScheduled = true;
        this.view.requestMeasure({
          read: (view) => measureInlineMathLineSpacing(view),
          write: (spacing) => {
            this.measureScheduled = false;
            if (applyInlineMathLineSpacing(spacing)) {
              this.scheduleMeasure();
            }
          },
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

export function typstRichMath(api: TypstParseAPI): Extension {
  const mathDecorationsField = StateField.define<DecorationSet>({
    create(state) {
      return buildDecorations(state, api);
    },
    update(_decos, tr) {
      return buildDecorations(tr.state, api);
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  return [
    typstNodesField,
    mathDecorationsField,
    cursorJumpFilter,
    createInlineMathLayoutPlugin(),
    createParseScheduler(api),
  ];
}
