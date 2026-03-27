use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

const LSP_EVENT_DIAGNOSTICS: &str = "lsp://diagnostics";
const LSP_EVENT_STATUS: &str = "lsp://status";
const LSP_EVENT_MESSAGE: &str = "lsp://message";
const PROJECT_CONFIG_PATH: &str = ".typsidian-lsp.json";
const XDG_CONFIG_SUFFIX: &str = "typsidian/lsp.json";
const XDG_DATA_SUFFIX: &str = "typsidian/lsp.log";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspServerConfig {
    #[serde(default)]
    pub id: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub root_uri: Option<String>,
    #[serde(default)]
    pub root_path: Option<String>,
    #[serde(default)]
    pub document_uri: Option<String>,
    #[serde(default)]
    pub document_path: Option<String>,
    #[serde(default = "default_language_id")]
    pub language_id: String,
    #[serde(default)]
    pub initialization_options: Option<Value>,
    #[serde(default)]
    pub settings: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedLspServerConfig {
    pub id: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub root_uri: Option<String>,
    pub document_uri: Option<String>,
    pub document_path: Option<String>,
    pub language_id: String,
    pub initialization_options: Option<Value>,
    pub settings: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedLspConfig {
    pub enabled: bool,
    pub servers: Vec<ResolvedLspServerConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(untagged)]
enum LspConfigFile {
    Single(LspServerConfig),
    Multi { servers: Vec<LspServerConfig> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspPosition {
    pub line: u32,
    pub character: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishDiagnosticsParams {
    #[serde(default)]
    server_id: String,
    uri: String,
    diagnostics: Vec<Value>,
    version: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LspStatusPayload {
    server_id: String,
    kind: String,
    message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LspMessagePayload {
    server_id: String,
    message: String,
}

fn default_language_id() -> String {
    "typst".to_string()
}

fn workspace_root() -> Result<PathBuf, String> {
    std::env::current_dir().map_err(|err| err.to_string())
}

fn config_search_paths(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
    let cwd = workspace_root()?;
    let mut candidates = vec![cwd.join(PROJECT_CONFIG_PATH)];

    if cwd.file_name().and_then(|name| name.to_str()) == Some("src-tauri") {
        candidates.push(cwd.join("..").join(PROJECT_CONFIG_PATH));
    }

    if let Ok(config_dir) = app.path().config_dir() {
        candidates.push(config_dir.join(XDG_CONFIG_SUFFIX));
    }

    if let Some(xdg_config_home) = std::env::var_os("XDG_CONFIG_HOME") {
        candidates.push(PathBuf::from(xdg_config_home).join(XDG_CONFIG_SUFFIX));
    } else if let Some(home) = std::env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join(".config").join(XDG_CONFIG_SUFFIX));
    }

    let mut unique = Vec::new();
    for path in candidates {
        let normalized = path.components().collect::<PathBuf>();
        if !unique.contains(&normalized) {
            unique.push(normalized);
        }
    }

    Ok(unique)
}

fn log_file_path() -> Result<PathBuf, String> {
    if let Some(xdg_data_home) = std::env::var_os("XDG_DATA_HOME") {
        return Ok(PathBuf::from(xdg_data_home).join(XDG_DATA_SUFFIX));
    }

    if let Some(home) = std::env::var_os("HOME") {
        return Ok(PathBuf::from(home)
            .join(".local")
            .join("share")
            .join(XDG_DATA_SUFFIX));
    }

    Err("failed to determine XDG data directory for LSP log".to_string())
}

fn append_lsp_log_line(line: &str) {
    let Ok(log_path) = log_file_path() else {
        eprintln!("{line}");
        return;
    };

    if let Some(parent) = log_path.parent() {
        if let Err(err) = fs::create_dir_all(parent) {
            eprintln!(
                "failed to create LSP log directory {}: {err}",
                parent.display()
            );
            return;
        }
    }

    match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(mut file) => {
            let _ = writeln!(file, "{line}");
        }
        Err(err) => {
            eprintln!("failed to open LSP log {}: {err}", log_path.display());
        }
    }
}

fn log_lsp_event(server_id: &str, kind: &str, message: &str) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    append_lsp_log_line(&format!("[{ts}] [{server_id}] [{kind}] {message}"));
}

fn encode_uri_path(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/');
        if is_unreserved {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn path_to_file_uri(path: &Path) -> Result<String, String> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        workspace_root()?.join(path)
    };
    let normalized = if absolute.exists() {
        absolute
            .canonicalize()
            .map_err(|err| format!("failed to canonicalize path {}: {err}", absolute.display()))?
    } else if let Some(parent) = absolute.parent() {
        if parent.exists() {
            let canonical_parent = parent.canonicalize().map_err(|err| {
                format!("failed to canonicalize path {}: {err}", parent.display())
            })?;
            if let Some(file_name) = absolute.file_name() {
                canonical_parent.join(file_name)
            } else {
                canonical_parent
            }
        } else {
            absolute
        }
    } else {
        absolute
    };

    Ok(format!("file://{}", encode_uri_path(&normalized)))
}

fn resolve_path(raw: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        Ok(path)
    } else {
        Ok(workspace_root()?.join(path))
    }
}

fn decode_hex(byte1: u8, byte2: u8) -> Option<u8> {
    fn hex_value(ch: u8) -> Option<u8> {
        match ch {
            b'0'..=b'9' => Some(ch - b'0'),
            b'a'..=b'f' => Some(ch - b'a' + 10),
            b'A'..=b'F' => Some(ch - b'A' + 10),
            _ => None,
        }
    }

    Some((hex_value(byte1)? << 4) | hex_value(byte2)?)
}

fn file_uri_to_path(uri: &str) -> Result<PathBuf, String> {
    let rest = uri
        .strip_prefix("file://")
        .ok_or_else(|| format!("unsupported uri: {uri}"))?;
    let bytes = rest.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let Some(decoded_byte) = decode_hex(bytes[index + 1], bytes[index + 2]) {
                decoded.push(decoded_byte);
                index += 3;
                continue;
            }
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    let decoded = String::from_utf8(decoded).map_err(|err| err.to_string())?;
    Ok(PathBuf::from(decoded))
}

fn resolve_uri(uri: &Option<String>, path: &Option<String>) -> Result<Option<String>, String> {
    match (uri, path) {
        (Some(uri), _) => Ok(Some(uri.clone())),
        (None, Some(path)) => Ok(Some(path_to_file_uri(&resolve_path(path)?)?)),
        (None, None) => Ok(None),
    }
}

fn resolve_document_path(
    uri: &Option<String>,
    path: &Option<String>,
) -> Result<Option<String>, String> {
    match (path, uri) {
        (Some(path), _) => Ok(Some(resolve_path(path)?.to_string_lossy().to_string())),
        (None, Some(uri)) if uri.starts_with("file://") => {
            Ok(Some(file_uri_to_path(uri)?.to_string_lossy().to_string()))
        }
        _ => Ok(None),
    }
}

fn load_lsp_config_file(app: &AppHandle) -> Result<Option<LspConfigFile>, String> {
    for config_path in config_search_paths(app)? {
        if !config_path.exists() {
            continue;
        }

        let content = fs::read_to_string(&config_path)
            .map_err(|err| format!("failed to read {}: {err}", config_path.display()))?;
        let parsed = serde_json::from_str::<LspConfigFile>(&content)
            .map_err(|err| format!("failed to parse {}: {err}", config_path.display()))?;
        return Ok(Some(parsed));
    }

    Ok(None)
}

fn resolve_server_config(
    index: usize,
    config: LspServerConfig,
) -> Result<ResolvedLspServerConfig, String> {
    let root_uri = resolve_uri(&config.root_uri, &config.root_path)?;
    let document_uri = resolve_uri(&config.document_uri, &config.document_path)?;
    let document_path = resolve_document_path(&config.document_uri, &config.document_path)?;
    Ok(ResolvedLspServerConfig {
        id: config.id.unwrap_or_else(|| format!("server-{}", index + 1)),
        command: config.command,
        args: config.args,
        env: config.env,
        root_uri,
        document_uri,
        document_path,
        language_id: config.language_id,
        initialization_options: config.initialization_options,
        settings: config.settings,
    })
}

#[tauri::command]
pub fn load_lsp_config(app: AppHandle) -> Result<Option<ResolvedLspConfig>, String> {
    let resolved = match load_lsp_config_file(&app)? {
        Some(LspConfigFile::Single(config)) => vec![resolve_server_config(0, config)?],
        Some(LspConfigFile::Multi { servers }) => servers
            .into_iter()
            .enumerate()
            .map(|(index, config)| resolve_server_config(index, config))
            .collect::<Result<Vec<_>, _>>()?,
        None => return Ok(None),
    };
    Ok(Some(ResolvedLspConfig {
        enabled: true,
        servers: resolved,
    }))
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    fs::read_to_string(resolve_path(&path)?).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn read_text_uri(uri: String) -> Result<String, String> {
    fs::read_to_string(file_uri_to_path(&uri)?).map_err(|err| err.to_string())
}

fn write_message(writer: &mut ChildStdin, payload: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(payload).map_err(|err| err.to_string())?;
    writer
        .write_all(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes())
        .map_err(|err| err.to_string())?;
    writer.write_all(&body).map_err(|err| err.to_string())?;
    writer.flush().map_err(|err| err.to_string())
}

fn read_message(reader: &mut BufReader<impl Read>) -> Result<Option<Value>, String> {
    let mut content_length = None::<usize>;
    loop {
        let mut line = String::new();
        let bytes_read = reader.read_line(&mut line).map_err(|err| err.to_string())?;
        if bytes_read == 0 {
            return Ok(None);
        }

        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }

        if let Some(value) = trimmed.strip_prefix("Content-Length:") {
            let length = value
                .trim()
                .parse::<usize>()
                .map_err(|err| format!("invalid Content-Length header: {err}"))?;
            content_length = Some(length);
        }
    }

    let content_length =
        content_length.ok_or_else(|| "missing Content-Length header".to_string())?;
    let mut body = vec![0u8; content_length];
    reader
        .read_exact(&mut body)
        .map_err(|err| err.to_string())?;
    let message = serde_json::from_slice::<Value>(&body).map_err(|err| err.to_string())?;
    Ok(Some(message))
}

struct LspProcess {
    child: Child,
    writer: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>>,
    next_request_id: AtomicU64,
}

impl LspProcess {
    fn send_request(&self, method: &str, params: Value) -> Result<Value, String> {
        let request_id = self.next_request_id.fetch_add(1, Ordering::SeqCst);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        });

        let (sender, receiver) = mpsc::channel();
        self.pending
            .lock()
            .map_err(|_| "failed to lock pending requests".to_string())?
            .insert(request_id, sender);

        let send_result = self.send_payload(&payload);
        if let Err(err) = send_result {
            let _ = self
                .pending
                .lock()
                .map_err(|_| "failed to lock pending requests".to_string())?
                .remove(&request_id);
            return Err(err);
        }

        receiver
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| format!("request timed out: {method}"))?
    }

    fn send_notification(&self, method: &str, params: Value) -> Result<(), String> {
        self.send_payload(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
    }

    fn send_payload(&self, payload: &Value) -> Result<(), String> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| "failed to lock lsp writer".to_string())?;
        write_message(&mut writer, payload)
    }
}

#[derive(Default)]
pub struct LspManager {
    processes: Mutex<HashMap<String, LspProcess>>,
}

impl LspManager {
    fn stop_one(process: &mut LspProcess) {
        let _ = process.child.kill();
        let _ = process.child.wait();
    }

    fn stop_inner(&self, server_id: Option<&str>) -> Result<(), String> {
        let mut processes = self
            .processes
            .lock()
            .map_err(|_| "failed to lock lsp manager".to_string())?;
        if let Some(server_id) = server_id {
            if let Some(mut process) = processes.remove(server_id) {
                Self::stop_one(&mut process);
            }
        } else {
            for (_, mut process) in processes.drain() {
                Self::stop_one(&mut process);
            }
        }
        Ok(())
    }

    fn with_process<T>(
        &self,
        server_id: &str,
        f: impl FnOnce(&LspProcess) -> Result<T, String>,
    ) -> Result<T, String> {
        let guard = self
            .processes
            .lock()
            .map_err(|_| "failed to lock lsp manager".to_string())?;
        let process = guard
            .get(server_id)
            .ok_or_else(|| format!("lsp server is not running: {server_id}"))?;
        f(process)
    }
}

fn emit_status(app: &AppHandle, server_id: &str, kind: &str, message: impl Into<String>) {
    let message = message.into();
    log_lsp_event(server_id, kind, &message);
    let _ = app.emit(
        LSP_EVENT_STATUS,
        LspStatusPayload {
            server_id: server_id.to_string(),
            kind: kind.to_string(),
            message,
        },
    );
}

fn spawn_reader_thread(
    app: AppHandle,
    server_id: String,
    stdout: impl Read + Send + 'static,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>>,
) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            match read_message(&mut reader) {
                Ok(Some(message)) => {
                    log_lsp_event(&server_id, "message", &message.to_string());
                    let _ = app.emit(
                        LSP_EVENT_MESSAGE,
                        LspMessagePayload {
                            server_id: server_id.clone(),
                            message: message.to_string(),
                        },
                    );
                    if let Some(id) = message.get("id").and_then(Value::as_u64) {
                        let result = if let Some(error) = message.get("error") {
                            Err(error.to_string())
                        } else {
                            Ok(message.get("result").cloned().unwrap_or(Value::Null))
                        };
                        if let Ok(mut pending_map) = pending.lock() {
                            if let Some(sender) = pending_map.remove(&id) {
                                let _ = sender.send(result);
                            }
                        }
                        continue;
                    }

                    if message.get("method").and_then(Value::as_str)
                        == Some("textDocument/publishDiagnostics")
                    {
                        if let Some(params) = message.get("params") {
                            if let Ok(mut payload) =
                                serde_json::from_value::<PublishDiagnosticsParams>(params.clone())
                            {
                                payload.server_id = server_id.clone();
                                let _ = app.emit(LSP_EVENT_DIAGNOSTICS, payload);
                            }
                        }
                    }
                }
                Ok(None) => {
                    emit_status(&app, &server_id, "stopped", "LSP server closed stdout");
                    break;
                }
                Err(err) => {
                    emit_status(
                        &app,
                        &server_id,
                        "error",
                        format!("LSP reader error: {err}"),
                    );
                    break;
                }
            }
        }
    });
}

fn spawn_stderr_thread(app: AppHandle, server_id: String, stderr: impl Read + Send + 'static) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => emit_status(&app, &server_id, "stderr", line.trim_end().to_string()),
                Err(err) => {
                    emit_status(
                        &app,
                        &server_id,
                        "error",
                        format!("LSP stderr error: {err}"),
                    );
                    break;
                }
            }
        }
    });
}

#[tauri::command]
pub fn lsp_start(
    app: AppHandle,
    manager: State<'_, LspManager>,
    server_id: String,
    config: LspServerConfig,
) -> Result<(), String> {
    manager.stop_inner(Some(&server_id))?;

    let mut command = Command::new(&config.command);
    command
        .args(&config.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in &config.env {
        command.env(key, value);
    }

    let mut child = command
        .spawn()
        .map_err(|err| format!("failed to spawn {}: {err}", config.command))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "failed to capture lsp stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "failed to capture lsp stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "failed to capture lsp stderr".to_string())?;

    let pending = Arc::new(Mutex::new(HashMap::<
        u64,
        mpsc::Sender<Result<Value, String>>,
    >::new()));
    spawn_reader_thread(app.clone(), server_id.clone(), stdout, pending.clone());
    spawn_stderr_thread(app.clone(), server_id.clone(), stderr);

    let process = LspProcess {
        child,
        writer: Arc::new(Mutex::new(stdin)),
        pending,
        next_request_id: AtomicU64::new(1),
    };

    let initialize_result = process.send_request(
        "initialize",
        json!({
            "processId": std::process::id(),
            "rootUri": config.root_uri,
            "capabilities": {
                "workspace": {
                    "configuration": true
                },
                "textDocument": {
                    "publishDiagnostics": {
                        "versionSupport": true
                    },
                    "hover": {
                        "contentFormat": ["markdown", "plaintext"]
                    },
                    "completion": {
                        "completionItem": {
                            "documentationFormat": ["markdown", "plaintext"],
                            "snippetSupport": true
                        }
                    },
                    "definition": {
                        "linkSupport": true
                    },
                    "references": {},
                    "diagnostic": {}
                }
            },
            "initializationOptions": config.initialization_options,
        }),
    )?;

    process.send_notification("initialized", json!({}))?;
    if let Some(settings) = config.settings.clone() {
        let _ = process.send_notification(
            "workspace/didChangeConfiguration",
            json!({ "settings": settings }),
        );
    }

    manager
        .processes
        .lock()
        .map_err(|_| "failed to lock lsp manager".to_string())?
        .insert(server_id.clone(), process);

    emit_status(
        &app,
        &server_id,
        "started",
        format!("LSP initialized: {}", initialize_result),
    );
    Ok(())
}

#[tauri::command]
pub fn lsp_stop(manager: State<'_, LspManager>, server_id: Option<String>) -> Result<(), String> {
    manager.stop_inner(server_id.as_deref())
}

#[tauri::command]
pub fn lsp_send(
    manager: State<'_, LspManager>,
    server_id: String,
    message: String,
) -> Result<(), String> {
    let payload = serde_json::from_str::<Value>(&message).map_err(|err| err.to_string())?;
    manager.with_process(&server_id, |process| process.send_payload(&payload))
}

#[tauri::command]
pub fn lsp_did_open(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
    language_id: String,
    version: i32,
    text: String,
) -> Result<(), String> {
    manager.with_process(&server_id, |process| {
        process.send_notification(
            "textDocument/didOpen",
            json!({
                "textDocument": {
                    "uri": uri,
                    "languageId": language_id,
                    "version": version,
                    "text": text,
                }
            }),
        )
    })
}

#[tauri::command]
pub fn lsp_did_change(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
    version: i32,
    text: String,
) -> Result<(), String> {
    manager.with_process(&server_id, |process| {
        process.send_notification(
            "textDocument/didChange",
            json!({
                "textDocument": {
                    "uri": uri,
                    "version": version,
                },
                "contentChanges": [
                    {
                        "text": text,
                    }
                ]
            }),
        )
    })
}

#[tauri::command]
pub fn lsp_did_close(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
) -> Result<(), String> {
    manager.with_process(&server_id, |process| {
        process.send_notification(
            "textDocument/didClose",
            json!({
                "textDocument": { "uri": uri }
            }),
        )
    })
}

#[tauri::command]
pub fn lsp_hover(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
    position: LspPosition,
) -> Result<Value, String> {
    manager.with_process(&server_id, |process| {
        process.send_request(
            "textDocument/hover",
            json!({
                "textDocument": { "uri": uri },
                "position": position,
            }),
        )
    })
}

#[tauri::command]
pub fn lsp_completion(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
    position: LspPosition,
) -> Result<Value, String> {
    manager.with_process(&server_id, |process| {
        process.send_request(
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri },
                "position": position,
            }),
        )
    })
}

#[tauri::command]
pub fn lsp_definition(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
    position: LspPosition,
) -> Result<Value, String> {
    manager.with_process(&server_id, |process| {
        process.send_request(
            "textDocument/definition",
            json!({
                "textDocument": { "uri": uri },
                "position": position,
            }),
        )
    })
}

#[tauri::command]
pub fn lsp_references(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
    position: LspPosition,
    include_declaration: bool,
) -> Result<Value, String> {
    manager.with_process(&server_id, |process| {
        process.send_request(
            "textDocument/references",
            json!({
                "textDocument": { "uri": uri },
                "position": position,
                "context": {
                    "includeDeclaration": include_declaration,
                }
            }),
        )
    })
}

#[tauri::command]
pub fn lsp_document_diagnostic(
    manager: State<'_, LspManager>,
    server_id: String,
    uri: String,
) -> Result<Value, String> {
    manager.with_process(&server_id, |process| {
        process.send_request(
            "textDocument/diagnostic",
            json!({
                "textDocument": { "uri": uri }
            }),
        )
    })
}
