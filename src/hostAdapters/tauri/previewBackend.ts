import {
  TypstMathPreviewModule,
  type MathPreviewDocumentResult,
  type MathPreviewReplacement,
  createTypstMathRenderStyle,
  type TypstPreviewRenderContext,
} from "../../mathPreviewModule";
import { getTypstMathRenderer } from "../../mathRenderer/engine";
import { createTauriMathSyntaxAnalyzer } from "./mathSyntaxAnalyzer";
import type { MathSyntaxNode } from "../../mathSyntax/types";
import type { TypstMathRenderResult } from "../../mathRenderer/protocol";

const MAX_RENDER_CACHE_ENTRIES = 256;

function buildRenderCacheKey(
  snippet: string,
  isBlock: boolean,
  textColor: string,
  fontSizePt: number,
): string {
  return [isBlock ? "block" : "inline", textColor, fontSizePt, snippet].join(
    ":",
  );
}

class TauriTypstPreviewBackend {
  private readonly renderCache = new Map<string, TypstMathRenderResult>();
  private readonly renderPromises = new Map<
    string,
    Promise<TypstMathRenderResult>
  >();
  private readonly previewModule: TypstMathPreviewModule;

  constructor(
    private readonly fonts: { textFont: string; mathFont: string },
  ) {
    this.previewModule = new TypstMathPreviewModule(
      createTauriMathSyntaxAnalyzer(),
      getTypstMathRenderer(),
      fonts,
    );
  }

  analyze(source: string): Promise<MathSyntaxNode[]> {
    return this.previewModule.analyze(source);
  }

  analyzeAndRender(
    source: string,
    context: TypstPreviewRenderContext,
  ): Promise<MathPreviewDocumentResult> {
    return this.previewModule.analyzeAndRender({ source, context });
  }

  renderNodes(
    nodes: MathSyntaxNode[],
    context: TypstPreviewRenderContext,
  ): Promise<MathPreviewReplacement[]> {
    return this.previewModule.renderNodes({ nodes, context });
  }

  async renderMath(
    snippet: string,
    isBlock: boolean,
    context: TypstPreviewRenderContext,
  ): Promise<TypstMathRenderResult> {
    const style = createTypstMathRenderStyle(context, this.fonts);
    const cacheKey = buildRenderCacheKey(
      snippet,
      isBlock,
      style.textColor,
      style.fontSizePt,
    );
    const cached = this.getCachedRender(cacheKey);
    if (cached != null) return cached;

    const pending = this.renderPromises.get(cacheKey);
    if (pending != null) return pending;

    const renderPromise = this.previewModule
      .renderNode({ snippet, isBlock }, context)
      .then((rendered) => {
        this.setCachedRender(cacheKey, rendered);
        return rendered;
      })
      .finally(() => {
        this.renderPromises.delete(cacheKey);
      });

    this.renderPromises.set(cacheKey, renderPromise);
    return renderPromise;
  }

  private getCachedRender(key: string): TypstMathRenderResult | undefined {
    const cached = this.renderCache.get(key);
    if (cached == null) return undefined;

    this.renderCache.delete(key);
    this.renderCache.set(key, cached);
    return cached;
  }

  private setCachedRender(key: string, rendered: TypstMathRenderResult): void {
    if (this.renderCache.has(key)) {
      this.renderCache.delete(key);
    }
    this.renderCache.set(key, rendered);

    while (this.renderCache.size > MAX_RENDER_CACHE_ENTRIES) {
      const oldestKey = this.renderCache.keys().next().value;
      if (oldestKey == null) break;
      this.renderCache.delete(oldestKey);
    }
  }
}

let singleton: TauriTypstPreviewBackend | null = null;

export function getTauriTypstPreviewBackend(fonts: {
  textFont: string;
  mathFont: string;
}): TauriTypstPreviewBackend {
  if (singleton == null) {
    singleton = new TauriTypstPreviewBackend(fonts);
  }
  return singleton;
}

export type { TauriTypstPreviewBackend };
