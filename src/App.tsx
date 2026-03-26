import { useEffect, useState, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import CodeMirror, { basicSetup } from "@uiw/react-codemirror";
import { vim } from "@replit/codemirror-vim";
import {
  typstRichMath,
  TypstAstNode,
  TypstRenderContext,
} from "./typstPreview";

import { $typst } from "@myriaddreamin/typst.ts";
import compilerWasmUrl from "@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm?url";
import rendererWasmUrl from "@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url";

const TYPST_TEXT_FONT = "Source Serif 4";
const TYPST_MATH_FONT = "Libertinus Math";
const EDITOR_FONT_SIZE_PT = 18;
const EDITOR_LINE_HEIGHT = 1.5;
const EDITOR_FONT_WEIGHT = 100;
const APP_BACKGROUND = "#1f2430";
const APP_FOREGROUND = "#d6deeb";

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
  
  // 提取公式内部的内容，并挂载测量探针
  let content = wrapper(
    math.attach(math.limits(body.body), b: pad([#none#math-bot-label], -1em))
      + sym.wj
      + math.attach(math.limits([#none]), b: pad([#none#math-ref-bot-label], -1em))
  )

  let shift-val = calc.round(y-shifts.final().at(formula-cnt, default: 0pt) / text.size, digits: 3)

  // 利用超链接隐写术，将位移数值藏进 SVG 的 href 属性里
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

export default function App() {
  const [wasmReady, setWasmReady] = useState(false);

  useEffect(() => {
    async function initTypst() {
      try {
        $typst.setCompilerInitOptions({ getModule: () => compilerWasmUrl });
        $typst.setRendererInitOptions({ getModule: () => rendererWasmUrl });
        await $typst.svg({ mainContent: " " }); 
        setWasmReady(true);
        console.log("🚀 Typst Wasm Compiler & Renderer are ready!");
      } catch (err) {
        console.error("Failed to init Typst Wasm:", err);
      }
    }
    initTypst();
  }, []);

  const extensions = useMemo(() => {
    if (!wasmReady) return [];

    return [
      vim({ status: true }),
      basicSetup({
        highlightActiveLine: false,
        highlightActiveLineGutter: false,
      }),
      typstRichMath({
        debounceMs: 150,
        parse: async (source: string) => {
          return await invoke<TypstAstNode[]>("parse_typst_ast", { source });
        },
        renderMath: async (
          snippet: string,
          isBlock: boolean,
          context: TypstRenderContext
        ) => {
          
          let typstColor = "rgb(233, 213, 255)"; 
          const match = context.cssColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (match) {
            typstColor = `rgb(${match[1]}, ${match[2]}, ${match[3]})`;
          }

          const typePrefix = isBlock ? "block" : "inline";
          const fontSizePt = context.fontSizePx * CSS_PX_TO_TYPT_PT;
          const fontSizePtRounded = Number(fontSizePt.toFixed(3));
          const cacheKey = [
            typePrefix,
            typstColor,
            fontSizePtRounded,
            snippet,
          ].join(":");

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
              resultSvg = resultSvg.replace(/<a[^>]*href="yshift:[^"]*"[^>]*>[\s\S]*?<\/a>/g, '');
            }
            resultSvg = addSvgEmSizing(resultSvg, fontSizePtRounded);

            const finalHtml = isBlock 
              ? `<div class="typst-display-math">${resultSvg}</div>`
              : `<span class="typst-inline-math" style="vertical-align: -${shiftEm}em;">${resultSvg}</span>`;

            renderCache.set(cacheKey, finalHtml);
            return finalHtml;
            
          } catch (e) {
            console.error("Typst render failed:", e);
            return `<span style="color: #ef4444; border: 1px dashed #ef4444; padding: 2px 4px;">Error</span>`;
          }
        },
      }),
    ];
  }, [wasmReady]);

  return (
    <div style={{ height: "100vh", background: APP_BACKGROUND, padding: "20px" }}>
      <style>{`
  :root {
    color: ${APP_FOREGROUND};
    background: ${APP_BACKGROUND};
  }

  body {
    margin: 0;
    background: ${APP_BACKGROUND};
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

  .cm-lineNumbers .cm-gutterElement {
    font-family: "JetBrains Mono", monospace !important;
    font-size: 12pt !important;
    font-weight: 500 !important;
    color: #aab6c5 !important;
    padding: 0 12px 0 10px;
    text-align: right;
  }

  .cm-editor {
    background: #252b39;
  }

  .cm-scroller {
    position: relative;
  }

  .cm-gutters {
    background: #252b39;
    border-right: 1px solid rgba(214, 222, 235, 0.08);
  }

  .cm-vim-panel {
    background: #1b2130;
    color: #cdd8e6;
    border-top: 1px solid rgba(214, 222, 235, 0.08);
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
  
.typst-display-math {
  text-align: center;
}

.typst-display-math>svg {
  display: inline-block;
}

.typst-inline-math {
  display: inline-block;
  vertical-align: baseline;
}

/* Ensure inline math SVGs are inline */
.typst-inline-math>svg {
  display: inline-block;
  overflow: visible;
}

.typst-code-block {
  overflow-x: auto;
}
      `}</style>

      <CodeMirror
        value={INITIAL_DOC}
        height="100%"
        theme="dark"
        basicSetup={false}
        extensions={extensions}
        style={{ height: "100%" }}
      />
    </div>
  );
}
