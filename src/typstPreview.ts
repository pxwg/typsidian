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
      el.style.margin = '0';
      el.style.padding = '8px 0';
      el.style.boxSizing = 'border-box';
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
      builder.add(
        node.from,
        node.to,
        Decoration.replace({
          widget: new MathWidget(node, true, api),
          block: true,
          inclusive: false,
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
    createParseScheduler(api),
  ];
}
