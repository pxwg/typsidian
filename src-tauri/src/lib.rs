mod lsp;

use lsp::{
    load_lsp_config, lsp_completion, lsp_definition, lsp_did_change, lsp_did_close,
    lsp_did_open, lsp_document_diagnostic, lsp_hover, lsp_references, lsp_send, lsp_start,
    lsp_stop, read_text_file, read_text_uri, LspManager,
};
use serde::Serialize;
use typst_syntax::{parse, LinkedNode, SyntaxKind};

#[derive(Serialize)]
struct AstNode {
    range_id: String,
    #[serde(rename = "type")]
    node_type: String,
    from: usize,
    to: usize,
    snippet: String,
    is_block: bool,
    content_hash: String,
}

fn byte_to_utf16_offset(source: &str, byte_offset: usize) -> usize {
    source[..byte_offset].encode_utf16().count()
}

/// FNV-1a 32-bit hash over UTF-16 code units, matching the JS `hashString` in mathPreviewModel.ts.
fn hash_snippet(snippet: &str) -> String {
    let mut hash: u32 = 2166136261;
    for code_unit in snippet.encode_utf16() {
        hash ^= code_unit as u32;
        hash = hash.wrapping_mul(16777619);
    }
    format!("{:x}", hash)
}

#[cfg(test)]
mod tests {
    use super::hash_snippet;

    /// These expected values are produced by the JS `hashString` in mathPreviewModel.ts,
    /// verifying cross-language hash parity.
    #[test]
    fn hash_matches_js_fnv1a() {
        assert_eq!(hash_snippet("$x$"), "e028466f");
        assert_eq!(hash_snippet("$ x $"), "bd6ab47");
        assert_eq!(hash_snippet("$\\alpha + \\beta$"), "6d3cad74");
        assert_eq!(hash_snippet(""), "811c9dc5");
    }
}

fn detect_is_block(snippet: &str) -> bool {
    if snippet.contains('\n') {
        return true;
    }

    if snippet.len() >= 2 && snippet.starts_with('$') && snippet.ends_with('$') {
        let inner = &snippet[1..snippet.len() - 1];
        if inner.starts_with(char::is_whitespace) && inner.ends_with(char::is_whitespace) {
            return true;
        }
    }

    false
}

fn extract_equations(node: &LinkedNode, source: &str, out: &mut Vec<AstNode>) {
    if node.kind() == SyntaxKind::Equation {
        let start_byte = node.offset();
        let end_byte = start_byte + node.len();

        if start_byte <= end_byte && end_byte <= source.len() {
            let snippet = source[start_byte..end_byte].to_string();
            let is_block = detect_is_block(&snippet);

            out.push(AstNode {
                range_id: format!("eq:{}:{}", start_byte, end_byte),
                node_type: "equation".to_string(),
                from: byte_to_utf16_offset(source, start_byte),
                to: byte_to_utf16_offset(source, end_byte),
                snippet: snippet.clone(),
                is_block,
                content_hash: hash_snippet(&snippet),
            });
        }
        return;
    }

    for child in node.children() {
        extract_equations(&child, source, out);
    }
}

#[tauri::command]
fn parse_typst_ast(source: String) -> Vec<AstNode> {
    let syntax = parse(&source);
    let root = LinkedNode::new(&syntax);

    let mut nodes = Vec::new();
    extract_equations(&root, &source, &mut nodes);

    nodes.sort_by_key(|n| n.from);
    nodes
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(LspManager::default())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            parse_typst_ast,
            load_lsp_config,
            read_text_file,
            read_text_uri,
            lsp_start,
            lsp_stop,
            lsp_send,
            lsp_did_open,
            lsp_did_change,
            lsp_did_close,
            lsp_hover,
            lsp_completion,
            lsp_definition,
            lsp_references,
            lsp_document_diagnostic
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
