mod lsp;

use lsp::{
    load_lsp_config, lsp_completion, lsp_definition, lsp_did_change, lsp_did_close, lsp_did_open,
    lsp_document_diagnostic, lsp_hover, lsp_references, lsp_send, lsp_start, lsp_stop,
    read_text_file, read_text_uri, LspManager,
};
use typst_math_core::parse_math_spans;

#[tauri::command]
fn parse_typst_ast(source: String) -> Vec<typst_math_core::MathSpan> {
    parse_math_spans(&source)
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
