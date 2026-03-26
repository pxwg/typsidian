import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Vim, getCM } from "@replit/codemirror-vim";
import {
  autocompletion,
  closeCompletion,
  completionKeymap,
  moveCompletionSelection,
  snippet,
  startCompletion,
  type Completion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import { Prec } from "@codemirror/state";
import type { Extension, Text } from "@codemirror/state";
import {
  EditorView,
  hoverTooltip,
  keymap,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";

export interface ResolvedLspServerConfig {
  id: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  rootUri?: string | null;
  documentUri?: string | null;
  documentPath?: string | null;
  languageId: string;
  initializationOptions?: unknown;
  settings?: unknown;
}

export interface ResolvedLspConfig {
  enabled: boolean;
  servers: ResolvedLspServerConfig[];
}

export interface LspStatusPayload {
  serverId: string;
  kind: string;
  message: string;
}

interface PublishDiagnosticsPayload {
  serverId: string;
  uri: string;
  diagnostics: Array<LspDiagnostic>;
  version?: number | null;
}

interface LspPosition {
  line: number;
  character: number;
}

interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

interface LspLocation {
  uri: string;
  range: LspRange;
}

interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  message: string;
}

interface LspCompletionItem {
  label: string;
  detail?: string;
  documentation?: string | { kind?: string; value?: string };
  kind?: number;
  insertText?: string;
  textEditText?: string;
  sortText?: string;
  insertTextFormat?: number;
  commitCharacters?: string[];
  textEdit?:
    | {
        newText: string;
        range: LspRange;
      }
    | {
        newText: string;
        insert: LspRange;
        replace: LspRange;
      };
}

interface LspCompletionList {
  items: LspCompletionItem[];
  itemDefaults?: {
    commitCharacters?: string[];
    editRange?:
      | LspRange
      | {
          insert: LspRange;
          replace: LspRange;
        };
  };
}

type WorkspaceBridge = {
  openUri(uri: string): Promise<EditorView | null>;
  status(message: string): void;
};

type FleetViewState = {
  diagnosticsByServer: Map<string, Diagnostic[]>;
};

function posToOffset(doc: Text, pos: LspPosition): number {
  const line = doc.line(pos.line + 1);
  return Math.min(line.from + pos.character, line.to);
}

function offsetToPos(doc: Text, offset: number): LspPosition {
  const line = doc.lineAt(offset);
  return { line: line.number - 1, character: offset - line.from };
}

function severityFromLsp(severity?: number): Diagnostic["severity"] {
  return severity === 1 ? "error" : severity === 2 ? "warning" : severity === 3 ? "info" : "hint";
}

function mapDiagnostics(doc: Text, diagnostics: LspDiagnostic[]): Diagnostic[] {
  return diagnostics.map((item) => ({
    from: posToOffset(doc, item.range.start),
    to: posToOffset(doc, item.range.end),
    severity: severityFromLsp(item.severity),
    message: item.message,
  }));
}

function mergeDiagnostics(state: FleetViewState): Diagnostic[] {
  return Array.from(state.diagnosticsByServer.values()).flat();
}

function uriToPath(uri: string): string {
  return decodeURIComponent(uri.replace(/^file:\/\//, ""));
}

function completionKind(kind?: number): string | undefined {
  switch (kind) {
    case 2:
      return "method";
    case 3:
      return "function";
    case 5:
      return "variable";
    case 6:
      return "class";
    case 9:
      return "module";
    case 14:
      return "keyword";
    default:
      return undefined;
  }
}

function escapeSnippetTabstops(text: string): string {
  return text.replace(/\$(\d+)/g, "${$1}");
}

function completionRank(query: string, label: string, sortText?: string): [number, string, string] {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedLabel = label.toLowerCase();
  if (!normalizedQuery) return [0, sortText ?? label, label];
  if (normalizedLabel.startsWith(normalizedQuery)) return [0, sortText ?? label, label];
  if (normalizedLabel.includes(`.${normalizedQuery}`)) return [1, sortText ?? label, label];
  if (normalizedLabel.includes(`/${normalizedQuery}`)) return [1, sortText ?? label, label];
  if (normalizedLabel.includes(`_${normalizedQuery}`)) return [1, sortText ?? label, label];
  if (normalizedLabel.includes(normalizedQuery)) return [2, sortText ?? label, label];
  return [3, sortText ?? label, label];
}

function completionRange(
  context: CompletionContext,
  result: LspCompletionItem[] | LspCompletionList,
): { from: number; to: number } {
  const items = Array.isArray(result) ? result : result.items;
  if (!items.length) return { from: context.pos, to: context.pos };
  const defaults = Array.isArray(result) ? undefined : result.itemDefaults;
  const item = items[0];
  const range = defaults?.editRange
    ? "insert" in defaults.editRange
      ? defaults.editRange.insert
      : defaults.editRange
    : item.textEdit
      ? "range" in item.textEdit
        ? item.textEdit.range
        : item.textEdit.insert
      : null;
  if (!range) {
    return context.state.wordAt(context.pos) ?? { from: context.pos, to: context.pos };
  }
  const line = context.state.doc.line(context.pos ? context.state.doc.lineAt(context.pos).number : 1);
  return {
    from: line.from + range.start.character,
    to: line.from + range.end.character,
  };
}

function hoverToText(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const contents = (result as { contents?: unknown }).contents;
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) {
    return contents
      .map((item) => hoverToText({ contents: item }))
      .filter(Boolean)
      .join("\n\n");
  }
  if (contents && typeof contents === "object") {
    const value = (contents as { value?: unknown }).value;
    if (typeof value === "string") return value;
    const language = (contents as { language?: unknown }).language;
    if (typeof language === "string" && typeof value === "string") return `(${language})\n${value}`;
  }
  return null;
}

function locationsFromResponse(result: unknown): LspLocation[] {
  if (!result) return [];
  if (Array.isArray(result)) {
    return result.flatMap((item) => locationsFromResponse(item));
  }
  if (typeof result !== "object") return [];
  if ("targetUri" in (result as Record<string, unknown>)) {
    const link = result as {
      targetUri: string;
      targetSelectionRange?: LspRange;
      targetRange: LspRange;
    };
    return [
      {
        uri: link.targetUri,
        range: link.targetSelectionRange ?? link.targetRange,
      },
    ];
  }
  if ("uri" in (result as Record<string, unknown>)) {
    return [result as LspLocation];
  }
  return [];
}

async function tryInvoke<T>(command: string, payload: Record<string, unknown>): Promise<T | null> {
  try {
    return await invoke<T>(command, payload);
  } catch {
    return null;
  }
}

async function fetchPullDiagnostics(serverId: string, uri: string): Promise<LspDiagnostic[] | null> {
  const report = await tryInvoke<unknown>("lsp_document_diagnostic", { serverId, uri });
  if (!report || typeof report !== "object") return null;
  const items = (report as { items?: unknown }).items;
  return Array.isArray(items) ? (items as LspDiagnostic[]) : null;
}

export interface LspFleet {
  extension: (uri: string, languageId: string) => Extension;
  stop: () => Promise<void>;
  serverCount: number;
}

export async function loadLspConfig(): Promise<ResolvedLspConfig | null> {
  return invoke<ResolvedLspConfig | null>("load_lsp_config");
}

export async function readTextFile(path: string): Promise<string> {
  return invoke<string>("read_text_file", { path });
}

export async function readTextUri(uri: string): Promise<string> {
  return invoke<string>("read_text_uri", { uri });
}

export function uriToDisplayPath(uri: string): string {
  return uri.startsWith("file://") ? uriToPath(uri) : uri;
}

export async function startLspFleet(
  config: ResolvedLspConfig,
  bridge: WorkspaceBridge,
  onStatus: (payload: LspStatusPayload) => void,
): Promise<LspFleet> {
  const unlistenStatus = await listen<LspStatusPayload>("lsp://status", (event) => {
    onStatus(event.payload);
  });

  for (const server of config.servers) {
    await invoke("lsp_start", {
      serverId: server.id,
      config: {
        id: server.id,
        command: server.command,
        args: server.args,
        env: server.env,
        rootUri: server.rootUri,
        documentUri: server.documentUri,
        documentPath: server.documentPath,
        languageId: server.languageId,
        initializationOptions: server.initializationOptions,
        settings: server.settings,
      },
    });
  }

  const extension = (uri: string, languageId: string): Extension => {
    const viewState = new WeakMap<EditorView, FleetViewState>();
    let latestVersion = 1;

    const syncSnapshot = async (doc: Text, version: number) => {
      const text = doc.toString();
      await Promise.all(
        config.servers.map((server) =>
          invoke("lsp_did_change", {
            serverId: server.id,
            uri,
            version,
            text,
          }).catch(() => undefined),
        ),
      );
    };

    const requestAllDiagnostics = async (view: EditorView) => {
      const state = viewState.get(view);
      if (!state) return;
      await syncSnapshot(view.state.doc, latestVersion);
      await Promise.all(
        config.servers.map(async (server) => {
          const pulled = await fetchPullDiagnostics(server.id, uri);
          if (!pulled) return;
          state.diagnosticsByServer.set(server.id, mapDiagnostics(view.state.doc, pulled));
        }),
      );
      view.dispatch(setDiagnostics(view.state, mergeDiagnostics(state)));
    };

    const syncPlugin = ViewPlugin.fromClass(
      class {
        pending = -1;
        version = 1;

        constructor(readonly view: EditorView) {
          viewState.set(view, { diagnosticsByServer: new Map() });
          for (const server of config.servers) {
            void invoke("lsp_did_open", {
              serverId: server.id,
              uri,
              languageId,
              version: 1,
              text: view.state.doc.toString(),
            });
          }
          void requestAllDiagnostics(view);
        }

        update(update: ViewUpdate) {
          if (!update.docChanged) return;
          this.version += 1;
          latestVersion = this.version;
          const inserted = update.state.sliceDoc(
            update.state.selection.main.head - 1,
            update.state.selection.main.head,
          );
          if (/[A-Za-z0-9_#.@/-]/.test(inserted)) {
            queueMicrotask(() => {
              try {
                startCompletion(update.view);
              } catch (error) {
                console.debug("[lsp] startCompletion failed", error);
              }
            });
          }
          if (this.pending > -1) clearTimeout(this.pending);
          this.pending = window.setTimeout(() => {
            this.pending = -1;
            void syncSnapshot(update.view.state.doc, this.version).then(() =>
              requestAllDiagnostics(update.view),
            );
          }, 300);
        }

        destroy() {
          if (this.pending > -1) clearTimeout(this.pending);
          for (const server of config.servers) {
            void invoke("lsp_did_close", { serverId: server.id, uri });
          }
          viewState.delete(this.view);
        }
      },
    );

    const diagnosticsListener = ViewPlugin.fromClass(
      class {
        unlisten: Promise<UnlistenFn>;

        constructor(readonly view: EditorView) {
          this.unlisten = listen<PublishDiagnosticsPayload>("lsp://diagnostics", (event) => {
            if (event.payload.uri !== uri) return;
            const state = viewState.get(view);
            if (!state) return;
            state.diagnosticsByServer.set(
              event.payload.serverId,
              mapDiagnostics(view.state.doc, event.payload.diagnostics),
            );
            view.dispatch(setDiagnostics(view.state, mergeDiagnostics(state)));
          });
        }

        destroy() {
          void this.unlisten.then((fn) => fn());
        }
      },
    );

    const completionSource = async (context: CompletionContext) => {
      const word = context.matchBefore(/[^\s()[\]{},"']*/);
      if (!word && !context.explicit) return null;
      await syncSnapshot(context.state.doc, latestVersion);

      const position = offsetToPos(context.state.doc, context.pos);
      const results = await Promise.all(
        config.servers.map((server) =>
          tryInvoke<unknown>("lsp_completion", { serverId: server.id, uri, position }),
        ),
      );

      console.debug(
        "[lsp] completion responses",
        results.map((result, index) => {
          const items = Array.isArray(result)
            ? result.length
            : Array.isArray((result as { items?: unknown[] } | null)?.items)
              ? (result as { items: unknown[] }).items.length
              : 0;
          return `${config.servers[index].id}=${items}`;
        }),
      );

      const options: Array<Completion & { rank: [number, string, string] }> = [];
      const query = word?.text ?? "";
      for (const result of results) {
        const completionResult = Array.isArray(result)
          ? (result as LspCompletionItem[])
          : Array.isArray((result as { items?: unknown[] } | null)?.items)
            ? (result as LspCompletionList)
            : null;
        if (!completionResult) continue;
        const items = Array.isArray(completionResult)
          ? completionResult
          : completionResult.items;
        for (const item of items) {
          const text =
            item.textEdit?.newText ?? item.textEditText ?? item.insertText ?? item.label;
          const label = item.insertTextFormat === 2 ? item.label : text;
          options.push({
            label,
            detail: item.detail,
            type: completionKind(item.kind),
            info:
              typeof item.documentation === "string"
                ? item.documentation
                : item.documentation?.value,
            sortText: item.sortText,
            commitCharacters: item.commitCharacters,
            rank: completionRank(query, label, item.sortText),
            apply:
              item.insertTextFormat === 2
                ? (view, completion, from, to) =>
                    snippet(escapeSnippetTabstops(text))(view, completion, from, to)
                : text,
          });
        }
      }

      if (!options.length) return null;
      options.sort((left, right) => {
        if (left.rank[0] !== right.rank[0]) return left.rank[0] - right.rank[0];
        const sortTextOrder = left.rank[1].localeCompare(right.rank[1]);
        if (sortTextOrder !== 0) return sortTextOrder;
        return left.rank[2].localeCompare(right.rank[2]);
      });
      const { from, to } = completionRange(
        context,
        Array.isArray(results[0]) || Array.isArray((results[0] as { items?: unknown[] } | null)?.items)
          ? (results[0] as LspCompletionItem[] | LspCompletionList)
          : [],
      );
      return {
        from: word ? Math.min(word.from, from) : from,
        to,
        options: options.map(({ rank: _rank, ...option }) => option),
        filter: false,
      };
    };

    const hoverExt = hoverTooltip(async (view, pos): Promise<Tooltip | null> => {
      await syncSnapshot(view.state.doc, latestVersion);
      const position = offsetToPos(view.state.doc, pos);
      const results = await Promise.all(
        config.servers.map((server) =>
          tryInvoke<unknown>("lsp_hover", { serverId: server.id, uri, position }),
        ),
      );
      const texts = results.map(hoverToText).filter(Boolean) as string[];
      if (!texts.length) return null;

      return {
        pos,
        above: true,
        create() {
          const dom = document.createElement("div");
          dom.className = "cm-lsp-hover-tooltip cm-lsp-documentation";
          dom.innerHTML = texts.map((text) => `<pre>${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!))}</pre>`).join("");
          return { dom };
        },
      };
    });

    const gotoDefinition = (bridge: WorkspaceBridge) => (view: EditorView) => {
      void (async () => {
        await syncSnapshot(view.state.doc, latestVersion);
        const position = offsetToPos(view.state.doc, view.state.selection.main.head);
        const results = await Promise.all(
          config.servers.map((server) =>
            tryInvoke<unknown>("lsp_definition", { serverId: server.id, uri, position }),
          ),
        );
        const locations = results.flatMap(locationsFromResponse);
        const first = locations[0];
        if (!first) return;

        if (first.uri === uri) {
          const offset = posToOffset(view.state.doc, first.range.start);
          view.dispatch({ selection: { anchor: offset }, scrollIntoView: true });
          return;
        }

        const target = await bridge.openUri(first.uri);
        if (target) {
          const offset = posToOffset(target.state.doc, first.range.start);
          target.dispatch({ selection: { anchor: offset }, scrollIntoView: true });
        }
      })();
      return true;
    };

    const showReferences = (bridge: WorkspaceBridge) => (view: EditorView) => {
      void (async () => {
        await syncSnapshot(view.state.doc, latestVersion);
        const position = offsetToPos(view.state.doc, view.state.selection.main.head);
        const results = await Promise.all(
          config.servers.map((server) =>
            tryInvoke<unknown>("lsp_references", {
              serverId: server.id,
              uri,
              position,
              includeDeclaration: true,
            }),
          ),
        );
        const locations = results.flatMap(locationsFromResponse);
        const first = locations[0];
        if (!first) return;
        bridge.status(`Found ${locations.length} references across ${config.servers.length} LSP instances. Jumped to the first result.`);
        if (first.uri === uri) {
          const offset = posToOffset(view.state.doc, first.range.start);
          view.dispatch({ selection: { anchor: offset }, scrollIntoView: true });
          return;
        }
        const target = await bridge.openUri(first.uri);
        if (target) {
          const offset = posToOffset(target.state.doc, first.range.start);
          target.dispatch({ selection: { anchor: offset }, scrollIntoView: true });
        }
      })();
      return true;
    };

    return [
      syncPlugin,
      diagnosticsListener,
      autocompletion({ override: [completionSource] }),
      keymap.of(completionKeymap),
      Prec.highest(
        EditorView.domEventHandlers({
          keydown(event, view) {
            if (event.key === "Escape") {
              closeCompletion(view);
              const cm = getCM(view);
              if (cm) {
                Vim.handleKey(cm, "<Esc>", "user");
              }
              event.preventDefault();
              return true;
            }
            if (!event.ctrlKey) return false;
            if (event.key === "n" || event.key === "N") {
              const handled = moveCompletionSelection(true)(view);
              if (handled) {
                event.preventDefault();
                return true;
              }
            }
            if (event.key === "p" || event.key === "P") {
              const handled = moveCompletionSelection(false)(view);
              if (handled) {
                event.preventDefault();
                return true;
              }
            }
            return false;
          },
        }),
      ),
      hoverExt,
      keymap.of([
        {
          key: "F12",
          run: gotoDefinition(bridge),
          preventDefault: true,
        },
        {
          key: "Shift-F12",
          run: showReferences(bridge),
          preventDefault: true,
        },
      ]),
    ];
  };

  return {
    extension: (uri: string, languageId: string) => extension(uri, languageId),
    stop: async () => {
      for (const server of config.servers) {
        await invoke("lsp_stop", { serverId: server.id }).catch(() => undefined);
      }
      await unlistenStatus();
    },
    serverCount: config.servers.length,
  };
}
