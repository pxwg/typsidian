import { invoke } from "@tauri-apps/api/core";

import type {
  MathSyntaxAnalyzer,
  MathSyntaxNode,
  MathSyntaxTransportNode,
} from "../../mathSyntax/types";

function mapTransportNode(node: MathSyntaxTransportNode): MathSyntaxNode {
  return {
    id: node.range_id,
    from: node.from,
    to: node.to,
    snippet: node.snippet,
    isBlock: node.is_block,
    contentHash: node.content_hash,
  };
}

export function createTauriMathSyntaxAnalyzer(): MathSyntaxAnalyzer {
  return {
    async analyze(source: string): Promise<MathSyntaxNode[]> {
      const nodes = await invoke<MathSyntaxTransportNode[]>("parse_typst_ast", { source });
      return nodes.map(mapTransportNode);
    },
  };
}
