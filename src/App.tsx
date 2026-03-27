import { useEffect, useMemo, useRef, useState } from "react";
import CodeMirror, { basicSetup } from "@uiw/react-codemirror";
import { Vim, getCM, vim } from "@replit/codemirror-vim";
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  typstRichMath,
  type RenderedMathPayload,
  type TypstRenderContext,
} from "./typstPreview";
import { getTypstMathRenderer } from "./mathRenderer/engine";
import { createTauriMathSyntaxAnalyzer } from "./mathSyntax/tauriAnalyzer";
import { TypstMathPreviewModule, createTypstMathRenderStyle } from "./mathPreviewModule";
import { toTypstAstNodeLike } from "./mathSyntax/types";
import {
  loadLspConfig,
  readTextFile,
  readTextUri,
  startLspFleet,
  uriToDisplayPath,
  type LspFleet,
} from "./lsp";

const TYPST_TEXT_FONT = "Source Serif 4";
const TYPST_MATH_FONT = "Libertinus Math";
const EDITOR_FONT_SIZE_PT = 13;
const EDITOR_LINE_HEIGHT = 1.5;
const EDITOR_FONT_WEIGHT = 100;
const APP_BACKGROUND = "#1f2430";
const APP_FOREGROUND = "#d6deeb";
const PANEL_BACKGROUND = "#171c26";
const PANEL_BORDER = "rgba(214, 222, 235, 0.08)";

const INITIAL_DOC = `Inline math: $x^2 + y^2$

Block math:
$
sum_(i=1)^n x_i
$

Spaced block: $ a = b $
`;

const renderCache = new Map<string, RenderedMathPayload>();
const renderPromises = new Map<string, Promise<RenderedMathPayload>>();
const MAX_RENDER_CACHE_ENTRIES = 256;
const typstMathRenderer = getTypstMathRenderer();
const typstMathPreviewModule = new TypstMathPreviewModule(
  createTauriMathSyntaxAnalyzer(),
  typstMathRenderer,
  {
    textFont: TYPST_TEXT_FONT,
    mathFont: TYPST_MATH_FONT,
  },
);

type DocumentState = {
  uri: string;
  path: string | null;
  text: string;
};

function decodePathFromUri(uri: string): string | null {
  return uri.startsWith("file://") ? uriToDisplayPath(uri) : null;
}

function isVimInsertMode(view: EditorView): boolean {
  const cm = getCM(view);
  return Boolean(cm?.state.vim?.insertMode);
}

function getCachedRender(key: string): RenderedMathPayload | undefined {
  const cached = renderCache.get(key);
  if (cached == null) return undefined;

  renderCache.delete(key);
  renderCache.set(key, cached);
  return cached;
}

function setCachedRender(key: string, rendered: RenderedMathPayload): void {
  if (renderCache.has(key)) {
    renderCache.delete(key);
  }
  renderCache.set(key, rendered);

  while (renderCache.size > MAX_RENDER_CACHE_ENTRIES) {
    const oldestKey = renderCache.keys().next().value;
    if (oldestKey == null) break;
    renderCache.delete(oldestKey);
  }
}

function buildRenderCacheKey(
  snippet: string,
  isBlock: boolean,
  textColor: string,
  fontSizePt: number
): string {
  return [isBlock ? "block" : "inline", textColor, fontSizePt, snippet].join(
    ":"
  );
}

const vimImeGuard = Prec.highest(
  EditorView.domEventHandlers({
    beforeinput(event, view) {
      if (isVimInsertMode(view)) return false;
      if (event.inputType.startsWith("insert")) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    compositionstart(event, view) {
      if (isVimInsertMode(view)) return false;
      event.preventDefault();
      return true;
    },
    keydown(event, view) {
      if (isVimInsertMode(view)) return false;
      if (event.isComposing && event.key === "Enter") {
        event.preventDefault();
        return true;
      }
      return false;
    },
  }),
);

export default function App() {
  const [lspFleet, setLspFleet] = useState<LspFleet | null>(null);
  const [lspLanguageId, setLspLanguageId] = useState("typst");
  const [documentState, setDocumentState] = useState<DocumentState>({
    uri: "untitled:demo.typ",
    path: null,
    text: INITIAL_DOC,
  });
  const [editorView, setEditorView] = useState<EditorView | null>(null);

  const pendingViewResolvers = useRef(new Map<string, (view: EditorView | null) => void>());
  const lspFleetRef = useRef<LspFleet | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const documentUriRef = useRef(documentState.uri);

  useEffect(() => {
    lspFleetRef.current = lspFleet;
  }, [lspFleet]);

  useEffect(() => {
    editorViewRef.current = editorView;
  }, [editorView]);

  useEffect(() => {
    documentUriRef.current = documentState.uri;
  }, [documentState.uri]);

  useEffect(() => {
    Vim.unmap("<C-n>", "insert");
    Vim.unmap("<C-p>", "insert");
  }, []);

  useEffect(() => {
    let disposed = false;

    async function initLsp() {
      const config = await loadLspConfig().catch((error) => {
        console.error("Failed to load LSP config", error);
        return undefined;
      });
      if (disposed) return;

      if (config === undefined) {
        return;
      }

      if (!config) {
        return;
      }

      const primaryServer = config.servers[0];
      if (!primaryServer) {
        return;
      }

      let initialText = INITIAL_DOC;
      let initialPath: string | null = primaryServer.documentPath ?? null;
      let initialUri = primaryServer.documentUri ?? "untitled:main.typ";

      if (primaryServer.documentPath) {
        initialText = await readTextFile(primaryServer.documentPath).catch(() => INITIAL_DOC);
      } else if (primaryServer.documentUri?.startsWith("file://")) {
        initialText = await readTextUri(primaryServer.documentUri).catch(() => INITIAL_DOC);
        initialPath = decodePathFromUri(primaryServer.documentUri);
      }

      if (disposed) return;

      setDocumentState({
        uri: initialUri,
        path: initialPath,
        text: initialText,
      });

      const fleet = await startLspFleet(
        config,
        {
          openUri: async (uri) => {
            if (uri === documentUriRef.current && editorViewRef.current) return editorViewRef.current;

            const text = await readTextUri(uri);
            if (disposed) return null;

            const nextPath = decodePathFromUri(uri);
            const viewPromise = new Promise<EditorView | null>((resolve) => {
              pendingViewResolvers.current.set(uri, resolve);
            });

            setDocumentState({
              uri,
              path: nextPath,
              text,
            });

            return viewPromise;
          },
          status: () => {},
        },
        () => {},
      ).catch((error) => {
        console.error("Failed to start LSP controller", error);
        return null;
      });

      if (disposed) {
        await fleet?.stop();
        return;
      }

      setLspLanguageId(primaryServer.languageId);
      if (fleet) {
        setLspFleet(fleet);
      }
    }

    void initLsp();

    return () => {
      disposed = true;
      const fleet = lspFleetRef.current;
      setLspFleet(null);
      if (fleet) {
        void fleet.stop();
      }
      for (const resolve of pendingViewResolvers.current.values()) resolve(null);
      pendingViewResolvers.current.clear();
    };
  }, []);

  useEffect(() => {
    const resolver = pendingViewResolvers.current.get(documentState.uri);
    if (resolver && editorView) {
      resolver(editorView);
      pendingViewResolvers.current.delete(documentState.uri);
    }
  }, [documentState.uri, editorView]);

  const extensions = useMemo(() => {
    const result = [
      vimImeGuard,
      vim({ status: true }),
      basicSetup({
        highlightActiveLine: false,
        highlightActiveLineGutter: false,
      }),
    ];

    if (lspFleet) {
      result.push(lspFleet.extension(documentState.uri, lspLanguageId));
    }

    result.push(
      typstRichMath({
        debounceMs: 150,
        parse: async (source: string) => {
          const nodes = await typstMathPreviewModule.analyze(source);
          return nodes.map(toTypstAstNodeLike);
        },
        renderMath: async (
          snippet: string,
          isBlock: boolean,
          context: TypstRenderContext,
        ): Promise<RenderedMathPayload> => {
          const style = createTypstMathRenderStyle(context, {
            textFont: TYPST_TEXT_FONT,
            mathFont: TYPST_MATH_FONT,
          });
          const cacheKey = buildRenderCacheKey(
            snippet,
            isBlock,
            style.textColor,
            style.fontSizePt
          );
          const cached = getCachedRender(cacheKey);
          if (cached != null) return cached;

          const pending = renderPromises.get(cacheKey);
          if (pending != null) return pending;

          const renderPromise = typstMathRenderer
            .render({
              snippet,
              isBlock,
              style,
            })
            .then((rendered) => {
              setCachedRender(cacheKey, rendered);
              return rendered;
            })
            .finally(() => {
              renderPromises.delete(cacheKey);
            });

          renderPromises.set(cacheKey, renderPromise);
          return renderPromise;
        },
      }),
    );

    return result;
  }, [documentState.uri, lspFleet, lspLanguageId]);

  return (
    <div style={{ height: "100vh", background: APP_BACKGROUND, padding: "18px" }}>
      <style>{`
  :root {
    color: ${APP_FOREGROUND};
    background: ${APP_BACKGROUND};
  }

  body {
    margin: 0;
    background: ${APP_BACKGROUND};
  }

  .typsidian-shell {
    height: 100%;
  }

  .typsidian-editor {
    height: 100%;
    min-height: 0;
    border: 1px solid ${PANEL_BORDER};
    background: ${PANEL_BACKGROUND};
    overflow: hidden;
  }

  .cm-typst-math-wrapper {
    font: inherit !important;
    color: inherit !important;
    line-height: normal !important;
  }

  .cm-typst-hidden-source {
    color: transparent !important;
    caret-color: transparent !important;
    opacity: 0 !important;
    text-shadow: none !important;
  }

  .cm-typst-hidden-source::selection {
    color: transparent !important;
  }

  .cm-typst-block-overlay-root {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 2;
  }

  .cm-typst-block-overlay-item {
    position: absolute;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }

  .cm-typst-block-slot {
    pointer-events: none;
  }

  .cm-editor,
  .cm-content,
  .cm-line,
  .cm-scroller,
  .cm-gutters,
  .cm-gutterElement {
    font-family: "${TYPST_TEXT_FONT}", "STIX Two Text", serif !important;
    font-size: ${EDITOR_FONT_SIZE_PT}pt !important;
    font-weight: ${EDITOR_FONT_WEIGHT} !important;
    line-height: ${EDITOR_LINE_HEIGHT} !important;
    color: ${APP_FOREGROUND};
  }

  .cm-lineNumbers .cm-gutterElement,
  .cm-lsp-reference-line {
    font-family: "JetBrains Mono", monospace !important;
    font-size: 12pt !important;
    font-weight: 500 !important;
  }

  .cm-lineNumbers .cm-gutterElement {
    color: #aab6c5 !important;
    padding: 0 12px 0 10px;
    text-align: right;
  }

  .cm-editor,
  .cm-gutters {
    background: #252b39;
  }

  .cm-gutters {
    border-right: 1px solid ${PANEL_BORDER};
  }

  .cm-scroller {
    position: relative;
  }

  .cm-vim-panel,
  .cm-lsp-reference-panel,
  .cm-tooltip,
  .cm-panels {
    background: #1b2130;
    color: #cdd8e6;
  }

  .cm-vim-panel {
    border-top: 1px solid ${PANEL_BORDER};
    font-family: "JetBrains Mono", monospace;
    font-size: 11pt;
    min-height: 40px;
    display: flex;
    align-items: center;
    padding: 0 14px;
    box-sizing: border-box;
  }

  .cm-vim-panel input {
    background: transparent;
    color: inherit;
    border: none;
    box-shadow: none;
    padding: 0;
    margin: 0;
  }

  .cm-vim-panel input:focus {
    outline: none;
  }

  .cm-vim-message {
    color: #f6bd60;
  }

  .cm-tooltip {
    border: 1px solid ${PANEL_BORDER};
  }

  .cm-lsp-reference-panel {
    max-height: 240px;
    overflow: auto;
    padding: 8px 0;
  }

  .cm-lsp-reference-file {
    padding: 6px 14px;
    font-family: "JetBrains Mono", monospace;
    color: #8eb5ff;
  }

  .cm-lsp-reference {
    padding: 6px 14px;
    cursor: pointer;
  }

  .cm-lsp-reference[aria-selected="true"] {
    background: rgba(142, 181, 255, 0.12);
  }

  .typst-display-math {
    text-align: center;
  }

  .typst-display-math > svg,
  .typst-inline-math > svg {
    display: inline-block;
  }

  .typst-inline-math {
    display: inline-block;
    vertical-align: baseline;
  }

  .typst-code-block {
    overflow-x: auto;
  }

  /* Math source editing style: italic monospace, inspired by Obsidian's inline
     math appearance. Applied to the raw $...$ text when an editing island is
     active or the selection spans the node. The !important overrides are needed
     because .cm-editor sets a blanket font-family on all content. */
  .cm-typst-math-source {
    font-family: "JetBrains Mono", "Cascadia Code", "Fira Code", ui-monospace, monospace !important;
    font-style: italic !important;
    opacity: 0.9;
  }

  /* Token-level Typst math syntax highlighting (One Dark-inspired palette). */
  .cm-typst-math-delimiter { color: #546e7a; }
  .cm-typst-math-ident     { color: #82aaff; }
  .cm-typst-math-number    { color: #f78c6c; }
  .cm-typst-math-operator  { color: #89ddff; }
  .cm-typst-math-accent    { color: #c792ea; }
  .cm-typst-math-bracket   { color: #89ddff; }
  .cm-typst-math-hash      { color: #c792ea; }
  .cm-typst-math-string    { color: #c3e88d; }
      `}</style>

      <div className="typsidian-shell">
        <div className="typsidian-editor">
          <CodeMirror
            key={documentState.uri}
            value={documentState.text}
            height="100%"
            theme="dark"
            basicSetup={false}
            extensions={extensions}
            style={{ height: "100%" }}
            onChange={(value) => {
              setDocumentState((current) => ({ ...current, text: value }));
            }}
            onCreateEditor={(view) => {
              setEditorView(view);
            }}
          />
        </div>
      </div>
    </div>
  );
}
