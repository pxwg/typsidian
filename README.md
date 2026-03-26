# Typsidian

Typsidian is a Tauri + React Typst editor with inline math rendering in CodeMirror. It also supports generic LSP integration through Tauri-backed process management.

## LSP Features

When LSP is enabled, the editor supports:

- goto definition: `F12`
- find references: `Shift-F12`
- completion
- hover
- diagnostics

The frontend aggregates multiple LSP instances in CodeMirror, while Tauri starts local language server processes and forwards raw JSON-RPC over stdio.

## Configuration

Typsidian loads LSP config from these locations in order:

1. `.typsidian-lsp.json` in the project root
2. `$XDG_CONFIG_HOME/typsidian/lsp.json`
3. `~/.config/typsidian/lsp.json` when `XDG_CONFIG_HOME` is unset

Project-local config has priority over XDG config.

Example multi-instance config:

```json
{
  "servers": [
    {
      "id": "tinymist-a",
      "command": "tinymist",
      "args": ["lsp"],
      "env": {},
      "rootPath": ".",
      "documentPath": "main.typ",
      "languageId": "typst",
      "initializationOptions": {},
      "settings": {}
    },
    {
      "id": "tinymist-b",
      "command": "tinymist",
      "args": ["lsp"],
      "env": {},
      "rootPath": ".",
      "documentPath": "main.typ",
      "languageId": "typst",
      "initializationOptions": {},
      "settings": {}
    }
  ]
}
```

### Fields

- `servers`: a list of LSP instances attached to the same Typst window
- `id`: unique instance id
- `command`: LSP executable name or absolute path
- `args`: command-line arguments
- `env`: extra environment variables passed to the server
- `rootUri`: explicit workspace root URI
- `rootPath`: workspace root path, resolved relative to the repo root when `rootUri` is omitted
- `documentUri`: initial file URI to open
- `documentPath`: initial file path to open, resolved relative to the repo root when `documentUri` is omitted
- `languageId`: LSP language id sent to the server
- `initializationOptions`: forwarded into the `initialize` request
- `settings`: sent after startup through `workspace/didChangeConfiguration`

`rootUri` and `documentUri` take precedence over `rootPath` and `documentPath`.

For backward compatibility, a single-server object without `servers` still works.

## Example Configs

Two Typst LSP instances:

```json
{
  "servers": [
    {
      "id": "primary",
      "command": "tinymist",
      "args": ["lsp"],
      "rootPath": ".",
      "documentPath": "main.typ",
      "languageId": "typst"
    },
    {
      "id": "secondary",
      "command": "tinymist",
      "args": ["lsp"],
      "rootPath": ".",
      "documentPath": "main.typ",
      "languageId": "typst"
    }
  ]
}
```

Mixed Typst LSP instances:

```json
{
  "servers": [
    {
      "id": "tinymist",
      "command": "tinymist",
      "args": ["lsp"],
      "rootPath": ".",
      "documentPath": "main.typ",
      "languageId": "typst"
    },
    {
      "id": "custom-typst-lsp",
      "command": "/absolute/path/to/lsp-server",
      "args": ["--stdio"],
      "env": {
        "MY_SERVER_LOG": "debug"
      },
      "rootPath": ".",
      "documentPath": "main.typ",
      "languageId": "typst",
      "initializationOptions": {
        "featureFlags": {
          "semanticTokens": true
        }
      },
      "settings": {
        "server": {
          "diagnostics": true
        }
      }
    }
  ]
}
```

## Notes

- All configured Typst LSP instances participate in completion, hover, definition, references, and diagnostics.
- Cross-file definition and reference navigation work for `file://` targets.
- If neither the project-local config nor the XDG config exists, the editor still starts, but LSP stays disabled.
- The active document is loaded from `documentPath` or `documentUri` on startup.
- LSP status, stderr, and raw JSON-RPC messages are written to `$XDG_DATA_HOME/typsidian/lsp.log`, or `~/.local/share/typsidian/lsp.log` when `XDG_DATA_HOME` is unset.

## Development

```bash
pnpm install
pnpm tauri dev
```
