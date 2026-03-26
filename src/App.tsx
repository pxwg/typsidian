import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import CodeMirror, { basicSetup } from "@uiw/react-codemirror";
import { Vim, vim } from "@replit/codemirror-vim";
import type { EditorView } from "@codemirror/view";
import {
  typstRichMath,
  type TypstAstNode,
  type TypstRenderContext,
} from "./typstPreview";
import { $typst } from "@myriaddreamin/typst.ts";
import compilerWasmUrl from "@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm?url";
import rendererWasmUrl from "@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url";
import {
  loadLspConfig,
  readTextFile,
  readTextUri,
  startLspFleet,
  uriToDisplayPath,
  type LspFleet,
  type LspStatusPayload,
} from "./lsp";

const TYPST_TEXT_FONT = "Source Serif 4";
const TYPST_MATH_FONT = "Libertinus Math";
const EDITOR_FONT_SIZE_PT = 18;
const EDITOR_LINE_HEIGHT = 1.5;
const EDITOR_FONT_WEIGHT = 100;
const APP_BACKGROUND = "#1f2430";
const APP_FOREGROUND = "#d6deeb";
const PANEL_BACKGROUND = "#171c26";
const PANEL_BORDER = "rgba(214, 222, 235, 0.08)";

const TYPST_PREAMBLE = `
#set page(width: auto, height: auto, margin: 0pt)
#set text(font: "${TYPST_TEXT_FONT}")

#let math-bot-label = label("_math_bot_")
#let math-ref-bot-label = label("_math_ref_bot_")

#let y-shifts = state("y-shifts", ())
#let inline-math-count = counter("inline-math-count")

#let shift-inline-math(body) = context {
  let formula-cnt = inline-math-count.get().first()
  inline-math-count.step()
  let wrapper = text.with(top-edge: "bounds", bottom-edge: "bounds")

  let content = wrapper(
    math.attach(math.limits(body.body), b: pad([#none#math-bot-label], -1em))
      + sym.wj
      + math.attach(math.limits([#none]), b: pad([#none#math-ref-bot-label], -1em))
  )

  let shift-val = calc.round(y-shifts.final().at(formula-cnt, default: 0pt) / text.size, digits: 3)

  content + link("yshift:" + str(shift-val))[#box(width: 0pt, height: 0pt)]
}

#let math-export-template(doc) = {
  doc
  context {
    let math-bots = query(math-bot-label)
    let math-ref-bots = query(math-ref-bot-label)
    if math-bots.len() == inline-math-count.get().first() {
      let new-y-shifts = math-bots
        .zip(math-ref-bots, exact: true)
        .map(pair => {
          let (math-bot, math-ref-bot) = pair
          return math-bot.location().position().y - math-ref-bot.location().position().y
        })
      y-shifts.update(old => new-y-shifts)
    }
  }
}

#show: math-export-template
`;

const INITIAL_DOC = `Inline math: $x^2 + y^2$

Block math:
$
sum_(i=1)^n x_i
$

Spaced block: $ a = b $
`;

const renderCache = new Map<string, string>();
const CSS_PX_TO_TYPT_PT = 0.75;

type DocumentState = {
  uri: string;
  path: string | null;
  text: string;
};

function extractSvgDimension(svgTag: string, attr: string): number | null {
  const directMatch = svgTag.match(new RegExp(`\\s${attr}="([0-9.]+)(?:pt)?"`));
  if (directMatch) {
    const value = Number.parseFloat(directMatch[1]);
    if (Number.isFinite(value)) return value;
  }

  const dataMatch = svgTag.match(new RegExp(`\\sdata-${attr}="([0-9.]+)"`));
  if (dataMatch) {
    const value = Number.parseFloat(dataMatch[1]);
    if (Number.isFinite(value)) return value;
  }

  return null;
}

function addSvgEmSizing(svg: string, fontSizePt: number): string {
  const svgTagMatch = svg.match(/<svg\b[^>]*>/);
  if (!svgTagMatch || fontSizePt <= 0) return svg;

  const svgTag = svgTagMatch[0];
  const widthPt = extractSvgDimension(svgTag, "width");
  const heightPt = extractSvgDimension(svgTag, "height");
  if (widthPt == null || heightPt == null) return svg;

  const widthEm = Number((widthPt / fontSizePt).toFixed(6));
  const heightEm = Number((heightPt / fontSizePt).toFixed(6));

  return svg.replace(/<svg\b([^>]*)>/, (fullMatch, attrs: string) => {
    const styleMatch = attrs.match(/\sstyle="([^"]*)"/);
    const nextStyle = styleMatch
      ? `${styleMatch[1].trim().replace(/;?$/, ";")} width: ${widthEm}em; height: ${heightEm}em;`
      : `width: ${widthEm}em; height: ${heightEm}em;`;

    if (styleMatch) {
      return fullMatch.replace(styleMatch[0], ` style="${nextStyle}"`);
    }

    return `<svg${attrs} style="${nextStyle}">`;
  });
}

function decodePathFromUri(uri: string): string | null {
  return uri.startsWith("file://") ? uriToDisplayPath(uri) : null;
}

export default function App() {
  const [wasmReady, setWasmReady] = useState(false);
  const [lspFleet, setLspFleet] = useState<LspFleet | null>(null);
  const [lspEnabled, setLspEnabled] = useState(false);
  const [lspServerCount, setLspServerCount] = useState(0);
  const [lspLanguageId, setLspLanguageId] = useState("typst");
  const [lspStatus, setLspStatus] = useState<LspStatusPayload | null>(null);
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
    async function initTypst() {
      try {
        $typst.setCompilerInitOptions({ getModule: () => compilerWasmUrl });
        $typst.setRendererInitOptions({ getModule: () => rendererWasmUrl });
        await $typst.svg({ mainContent: " " });
        setWasmReady(true);
      } catch (error) {
        console.error("Failed to init Typst Wasm", error);
      }
    }
    void initTypst();
  }, []);

  useEffect(() => {
    let disposed = false;

    async function initLsp() {
      const config = await loadLspConfig().catch((error) => {
        console.error("Failed to load LSP config", error);
        setLspEnabled(false);
        setLspStatus({
          serverId: "config",
          kind: "error",
          message: `Failed to load LSP config: ${String(error)}`,
        });
        return undefined;
      });
      if (disposed) return;

      if (config === undefined) {
        return;
      }

      if (!config) {
        setLspEnabled(false);
        setLspStatus({
          serverId: "config",
          kind: "disabled",
          message: "LSP disabled. Add .typsidian-lsp.json or an XDG config at $XDG_CONFIG_HOME/typsidian/lsp.json.",
        });
        return;
      }

      const primaryServer = config.servers[0];
      if (!primaryServer) {
        setLspEnabled(false);
        setLspStatus({ kind: "disabled", serverId: "config", message: "No LSP servers configured." });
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
          status: (message) => {
            if (!disposed) {
              setLspStatus({ serverId: "fleet", kind: "info", message });
            }
          },
        },
        (status) => {
          if (!disposed) setLspStatus(status);
        },
      ).catch((error) => {
        console.error("Failed to start LSP controller", error);
        setLspStatus({
          serverId: "fleet",
          kind: "error",
          message: String(error),
        });
        return null;
      });

      if (disposed) {
        await fleet?.stop();
        return;
      }

      setLspLanguageId(primaryServer.languageId);
      if (fleet) {
        setLspEnabled(true);
        setLspServerCount(fleet.serverCount);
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
      vim({ status: true }),
      basicSetup({
        highlightActiveLine: false,
        highlightActiveLineGutter: false,
      }),
    ];

    if (lspFleet && lspEnabled) {
      result.push(lspFleet.extension(documentState.uri, lspLanguageId));
    }

    if (!wasmReady) return result;

    result.push(
      typstRichMath({
        debounceMs: 150,
        parse: async (source: string) => {
          return invoke<TypstAstNode[]>("parse_typst_ast", { source });
        },
        renderMath: async (
          snippet: string,
          isBlock: boolean,
          context: TypstRenderContext,
        ) => {
          let typstColor = "rgb(233, 213, 255)";
          const match = context.cssColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (match) typstColor = `rgb(${match[1]}, ${match[2]}, ${match[3]})`;

          const typePrefix = isBlock ? "block" : "inline";
          const fontSizePt = context.fontSizePx * CSS_PX_TO_TYPT_PT;
          const fontSizePtRounded = Number(fontSizePt.toFixed(3));
          const cacheKey = [typePrefix, typstColor, fontSizePtRounded, snippet].join(":");

          if (renderCache.has(cacheKey)) return renderCache.get(cacheKey)!;

          const dynamicTypographyConfig = [
            `#set text(font: "${TYPST_TEXT_FONT}", size: ${fontSizePtRounded}pt)`,
            `#show math.equation: set text(font: "${TYPST_MATH_FONT}", size: ${fontSizePtRounded}pt)`,
          ].join("\n") + "\n";
          const dynamicColorConfig = `#set text(fill: ${typstColor})\n`;
          const typstContent = isBlock ? snippet : `#shift-inline-math(${snippet})`;
          const fullTypstCode = `${TYPST_PREAMBLE}\n${dynamicTypographyConfig}${dynamicColorConfig}${typstContent}`;

          try {
            let resultSvg = await $typst.svg({ mainContent: fullTypstCode });
            let shiftEm = "0";
            const shiftMatch = resultSvg.match(/href="yshift:([0-9.\-]+)"/);
            if (shiftMatch) {
              shiftEm = shiftMatch[1];
              resultSvg = resultSvg.replace(/<a[^>]*href="yshift:[^"]*"[^>]*>[\s\S]*?<\/a>/g, "");
            }
            resultSvg = addSvgEmSizing(resultSvg, fontSizePtRounded);

            const finalHtml = isBlock
              ? `<div class="typst-display-math">${resultSvg}</div>`
              : `<span class="typst-inline-math" style="vertical-align: -${shiftEm}em;">${resultSvg}</span>`;

            renderCache.set(cacheKey, finalHtml);
            return finalHtml;
          } catch (error) {
            console.error("Typst render failed", error);
            return `<span style="color: #ef4444; border: 1px dashed #ef4444; padding: 2px 4px;">Error</span>`;
          }
        },
      }),
    );

    return result;
  }, [documentState.uri, lspFleet, lspEnabled, lspLanguageId, wasmReady]);

  const currentPath = documentState.path ?? uriToDisplayPath(documentState.uri);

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
    display: grid;
    grid-template-rows: auto 1fr;
    gap: 14px;
    height: 100%;
  }

  .typsidian-toolbar {
    display: grid;
    gap: 6px;
    padding: 12px 14px;
    border: 1px solid ${PANEL_BORDER};
    background: linear-gradient(180deg, rgba(37, 43, 57, 0.98), rgba(23, 28, 38, 0.98));
  }

  .typsidian-toolbar-main {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    align-items: baseline;
  }

  .typsidian-path {
    font-family: "JetBrains Mono", monospace;
    font-size: 11.5pt;
    color: #cdd8e6;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .typsidian-badges {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .typsidian-badge {
    font-family: "JetBrains Mono", monospace;
    font-size: 10.5pt;
    padding: 3px 8px;
    border: 1px solid ${PANEL_BORDER};
    color: #b9c7d8;
    background: rgba(255, 255, 255, 0.03);
  }

  .typsidian-badge[data-kind="started"] {
    color: #9adf9f;
  }

  .typsidian-badge[data-kind="error"] {
    color: #ff9a9a;
  }

  .typsidian-badge[data-kind="disabled"] {
    color: #f7c66b;
  }

  .typsidian-status {
    font-family: "JetBrains Mono", monospace;
    font-size: 10.5pt;
    color: #95a6bb;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .typsidian-editor {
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
      `}</style>

      <div className="typsidian-shell">
        <div className="typsidian-toolbar">
          <div className="typsidian-toolbar-main">
            <div className="typsidian-path">{currentPath}</div>
            <div className="typsidian-badges">
              <span className="typsidian-badge">LSP: {lspEnabled ? `${lspServerCount} on` : "off"}</span>
              <span className="typsidian-badge">Def: F12</span>
              <span className="typsidian-badge">Refs: Shift-F12</span>
              {lspStatus ? (
                <span className="typsidian-badge" data-kind={lspStatus.kind}>
                  {lspStatus.kind}
                </span>
              ) : null}
            </div>
          </div>
          <div className="typsidian-status">
            {lspStatus?.message ?? "Hover, completion, diagnostics, goto definition and references are available when LSP is enabled."}
          </div>
        </div>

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
