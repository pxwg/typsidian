# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Typsidian is a Tauri desktop app for editing and previewing Typst math equations. It provides a CodeMirror 6 editor with live SVG math rendering via a Typst WASM compiler, with a Rust backend for syntax parsing.

## Commands

```bash
# Frontend dev server (Vite on port 1420)
pnpm dev

# Full Tauri dev (native app with hot reload)
pnpm tauri dev

# Build
pnpm build           # Frontend only (tsc + vite)
pnpm tauri build     # Full desktop app

# Preview frontend build
pnpm preview
```

There are no lint or test commands configured.

## Architecture

### Rendering Pipeline

1. User types Typst source in CodeMirror editor (`src/App.tsx`)
2. `typstRichMath()` extension (`src/typstPreview.ts`) debounces and calls the Rust backend via Tauri IPC: `invoke("parse_typst_ast", { source })`
3. Rust (`src-tauri/src/lib.rs`) parses the source with `typst-syntax` and returns `AstNode[]` with UTF-16 offsets (browser-compatible), equation snippets, and `is_block` flags
4. The extension renders each equation to SVG using `@myriaddreamin/typst.ts` WASM compiler
5. CodeMirror decorations replace the raw `$...$` syntax with rendered `MathWidget` DOM nodes (inline `<span>` or block `<div>`)

### Key Design Decisions

- **UTF-16 offsets**: Rust converts byte offsets to UTF-16 for JavaScript compatibility (`byte_to_utf16_offset()` in `lib.rs`)
- **Block math detection**: An equation `$ ... $` is block if it has whitespace at both edges (Typst spec), or contains newlines
- **SVG caching**: Results cached by `"[type]:[color]:[snippet]"` key to avoid redundant WASM compilations
- **Dynamic color**: Math fill color is extracted from the editor's computed CSS `color` property at render time
- **Vertical alignment**: Inline math uses Typst label queries to correct baseline alignment
- **Cursor navigation**: Smart cursor jump logic skips rendered math widget boundaries when navigating up/down

### Key Files

- `src/typstPreview.ts` — The CodeMirror extension; contains `MathWidget`, decoration logic, cursor jump handling, and the WASM rendering call
- `src/App.tsx` — Editor setup, Typst preamble configuration (defines math fonts, page settings passed to WASM)
- `src-tauri/src/lib.rs` — `parse_typst_ast` Tauri command; all other Tauri boilerplate is in `main.rs` (mostly unused)

### Tauri IPC

The only active Tauri command is `parse_typst_ast(source: String) -> Vec<AstNode>`. The `greet` command in `main.rs` is a template stub and unused.

### App Configuration

- App bundle ID: `com.xinyu-xiang.typsidian`
- Default window: 800×600, titled "typsidian"
- CSP: disabled (`null`) in `tauri.conf.json`
- Vite dev port: 1420
