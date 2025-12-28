use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::DefaultBodyLimit;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use loro::{ExportMode, LoroDoc};
use serde::Deserialize;
use serde_json::json;
use tokio::process::Command;
use tokio::sync::{broadcast, Mutex};
use tower_http::services::ServeDir;

const MAX_TEXT_BYTES: u64 = 1_000_000;
const MAX_JSON_BODY_BYTES: usize = 256_000;
const WS_MAX_PAYLOAD_BYTES: usize = 2_000_000;

type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug)]
struct ApiError(StatusCode, String);

impl ApiError {
    fn bad_request(msg: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, msg.into())
    }

    fn conflict(msg: impl Into<String>) -> Self {
        Self(StatusCode::CONFLICT, msg.into())
    }

    fn internal(msg: impl Into<String>) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, msg.into())
    }

    fn payload_too_large(msg: impl Into<String>) -> Self {
        Self(StatusCode::PAYLOAD_TOO_LARGE, msg.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

#[derive(Clone)]
struct AppState {
    repo_dir: Option<PathBuf>,
    registry_path: PathBuf,
    inner: Arc<Mutex<InnerState>>,
}

#[derive(Clone)]
struct Room {
    doc: Arc<Mutex<LoroDoc>>,
    tx: broadcast::Sender<String>,
}

struct InnerState {
    collab_files: BTreeSet<String>,
    rooms: HashMap<String, Room>,
}

fn parse_relative_posix_path(input: &str) -> Result<String, String> {
    if input.is_empty() {
        return Err("path is required".into());
    }
    if input.as_bytes().contains(&0) {
        return Err("path contains NUL byte".into());
    }
    if input.contains('\\') {
        return Err("path contains backslash".into());
    }
    if input.starts_with('/') {
        return Err("path must be relative".into());
    }

    let is_dir = input.ends_with('/') || input.ends_with("/.");
    let mut parts: Vec<&str> = Vec::new();
    for seg in input.split('/') {
        match seg {
            "" | "." => {}
            ".." if parts.pop().is_none() => return Err("path escapes root".into()),
            ".." => {}
            s => parts.push(s),
        }
    }
    if parts.is_empty() {
        return Err("path escapes root".into());
    }
    if is_dir {
        return Err("path must not be a directory".into());
    }
    Ok(parts.join("/"))
}

fn validate_collab_path(input: &str) -> Result<String, String> {
    let p = parse_relative_posix_path(input)?;
    if !p.starts_with("collab/") {
        return Err("collab path must start with collab/".to_string());
    }
    let rest = &p["collab/".len()..];
    if rest.is_empty() {
        return Err("collab path is incomplete".to_string());
    }
    for seg in rest.split('/') {
        if seg.is_empty() {
            return Err("collab path contains empty segment".to_string());
        }
        if !seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Err("collab path contains invalid characters".to_string());
        }
    }
    Ok(p)
}

async fn read_collab_registry_file(path: &Path) -> Result<Vec<String>, String> {
    match tokio::fs::read_to_string(path).await {
        Ok(raw) => {
            let parsed: serde_json::Value =
                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            let Some(files) = parsed.get("files").and_then(|v| v.as_array()) else {
                return Ok(Vec::new());
            };
            Ok(files
                .iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(err.to_string()),
    }
}

async fn write_collab_registry_file(path: &Path, files: &[String]) -> Result<(), String> {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map_or(0, |d| d.as_millis());
    let tmp_path = PathBuf::from(format!(
        "{}.tmp-{}-{}",
        path.to_string_lossy(),
        std::process::id(),
        nonce
    ));
    let body =
        serde_json::to_string_pretty(&json!({ "files": files })).map_err(|e| e.to_string())? + "\n";
    tokio::fs::write(&tmp_path, body)
        .await
        .map_err(|e| e.to_string())?;
    tokio::fs::rename(&tmp_path, path)
        .await
        .map_err(|e| e.to_string())
}

async fn git_ls_files(repo_dir: &Path) -> Result<Vec<String>, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .arg("ls-files")
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("git ls-files failed: {stderr}").trim().to_string());
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    Ok(stdout
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect())
}

async fn read_repo_text_file(repo_dir: &Path, rel_path: &str) -> ApiResult<String> {
    let safe = parse_relative_posix_path(rel_path).map_err(ApiError::bad_request)?;
    let abs_path = repo_dir.join(&safe);
    if abs_path.strip_prefix(repo_dir).is_err() {
        return Err(ApiError::bad_request("path escapes repo"));
    }

    let st = tokio::fs::metadata(&abs_path)
        .await
        .map_err(|e| ApiError::bad_request(e.to_string()))?;
    if !st.is_file() {
        return Err(ApiError::bad_request("not a file"));
    }
    if st.len() > MAX_TEXT_BYTES {
        return Err(ApiError::payload_too_large("file too large"));
    }

    let bytes = tokio::fs::read(&abs_path)
        .await
        .map_err(|e| ApiError::bad_request(e.to_string()))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

impl AppState {
    fn new(repo_dir: Option<PathBuf>, registry_path: PathBuf) -> Self {
        Self {
            repo_dir,
            registry_path,
            inner: Arc::new(Mutex::new(InnerState {
                collab_files: BTreeSet::new(),
                rooms: HashMap::new(),
            })),
        }
    }

    async fn load_registry(&self) -> Result<(), String> {
        let files = read_collab_registry_file(&self.registry_path).await?;
        let mut inner = self.inner.lock().await;
        inner.collab_files.clear();
        for p in files {
            if let Ok(validated) = validate_collab_path(&p) {
                inner.collab_files.insert(validated);
            }
        }
        Ok(())
    }

    async fn persist_registry_locked(inner: &InnerState, path: &Path) -> Result<(), String> {
        let files: Vec<String> = inner.collab_files.iter().cloned().collect();
        write_collab_registry_file(path, &files).await
    }

    async fn get_or_create_room(&self, rel_path: &str) -> Room {
        {
            let inner = self.inner.lock().await;
            if let Some(room) = inner.rooms.get(rel_path) {
                return room.clone();
            }
        }

        let doc = LoroDoc::new();
        let _ = doc.set_peer_id(0);

        if let Some(repo_dir) = &self.repo_dir {
            if let Ok(initial) = read_repo_text_file(repo_dir, rel_path).await {
                if !initial.is_empty() {
                    let _ = doc.get_text("codemirror").insert(0, &initial);
                    doc.commit();
                }
            }
        }

        let (tx, _rx) = broadcast::channel(128);
        let room = Room {
            doc: Arc::new(Mutex::new(doc)),
            tx,
        };

        let mut inner = self.inner.lock().await;
        inner
            .rooms
            .entry(rel_path.to_string())
            .or_insert_with(|| room.clone())
            .clone()
    }

    async fn is_collab_file(&self, rel_path: &str) -> bool {
        let inner = self.inner.lock().await;
        inner.collab_files.contains(rel_path)
    }
}

#[derive(Deserialize)]
struct PathQuery {
    path: Option<String>,
}

async fn api_repo_list(State(state): State<AppState>) -> ApiResult<Json<serde_json::Value>> {
    let Some(repo_dir) = state.repo_dir.as_deref() else {
        return Err(ApiError::internal("REPO_DIR is not set"));
    };
    let files = git_ls_files(repo_dir).await.map_err(ApiError::internal)?;
    Ok(Json(json!({ "files": files })))
}

async fn api_repo_file(
    State(state): State<AppState>,
    Query(q): Query<PathQuery>,
) -> ApiResult<String> {
    let Some(repo_dir) = state.repo_dir.as_deref() else {
        return Err(ApiError::internal("REPO_DIR is not set"));
    };
    let p = q.path.unwrap_or_default();
    read_repo_text_file(repo_dir, &p).await
}

async fn api_collab_list(State(state): State<AppState>) -> ApiResult<Json<serde_json::Value>> {
    let inner = state.inner.lock().await;
    Ok(Json(json!({ "files": inner.collab_files })))
}

#[derive(Deserialize)]
struct CreateCollabBody {
    path: String,
}

async fn api_collab_create(
    State(state): State<AppState>,
    Json(body): Json<CreateCollabBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let collab_path = validate_collab_path(&body.path).map_err(ApiError::bad_request)?;
    let mut inner = state.inner.lock().await;
    if inner.collab_files.contains(&collab_path) {
        return Err(ApiError::conflict("already exists"));
    }
    inner.collab_files.insert(collab_path);
    if let Err(err) = AppState::persist_registry_locked(&inner, &state.registry_path).await {
        return Err(ApiError::bad_request(err));
    }
    Ok(Json(json!({ "ok": true })))
}

async fn ws_route(
    State(state): State<AppState>,
    Query(q): Query<PathQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.max_message_size(WS_MAX_PAYLOAD_BYTES)
        .max_frame_size(WS_MAX_PAYLOAD_BYTES)
        .on_upgrade(move |socket| handle_ws(state, socket, q.path.unwrap_or_default()))
}

async fn handle_ws(state: AppState, mut socket: WebSocket, raw_path: String) {
    let collab_path = match validate_collab_path(&raw_path) {
        Ok(p) => p,
        Err(err) => {
            let _ = socket
                .send(Message::Close(Some(CloseFrame {
                    code: 1008,
                    reason: Cow::Owned(err),
                })))
                .await;
            return;
        }
    };

    if !state.is_collab_file(&collab_path).await {
        let _ = socket
            .send(Message::Close(Some(CloseFrame {
                code: 1008,
                reason: Cow::Borrowed("not a collab file"),
            })))
            .await;
        return;
    }

    let room = state.get_or_create_room(&collab_path).await;
    let mut room_rx = room.tx.subscribe();
    let doc = room.doc;

    let snapshot = {
        let doc = doc.lock().await;
        doc.export(ExportMode::Snapshot).unwrap_or_default()
    };
    let _ = socket
        .send(Message::Text(
            serde_json::json!({
                "type": "snapshot",
                "data": BASE64.encode(snapshot),
            })
            .to_string(),
        ))
        .await;

    loop {
        tokio::select! {
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { break };
                if let Message::Text(raw) = msg {
                    let Some((ty, data)) = parse_ws_message(&raw) else { continue };
                    if ty != "update" { continue; }
                    let Some(data) = data else { continue; };
                    let Ok(bytes) = BASE64.decode(data) else { continue; };
                    let ok = {
                        let doc = doc.lock().await;
                        doc.import(&bytes).is_ok()
                    };
                    if !ok { continue; }
                    let _ = room.tx.send(raw);
                }
            }
            recv = room_rx.recv() => {
                let Ok(msg) = recv else { continue };
                if socket.send(Message::Text(msg)).await.is_err() { break; }
            }
        }
    }
}

fn parse_ws_message(raw: &str) -> Option<(String, Option<String>)> {
    let obj: serde_json::Value = serde_json::from_str(raw).ok()?;
    let ty = obj.get("type")?.as_str()?.to_string();
    let data = obj
        .get("data")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    Some((ty, data))
}

#[tokio::main]
async fn main() {
    let repo_dir = std::env::var_os("REPO_DIR").map(PathBuf::from).map(|p| {
        if p.is_absolute() {
            p
        } else {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(p)
        }
    });
    let registry_path = std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("collab.json");
    let state = AppState::new(repo_dir, registry_path);

    if let Err(err) = state.load_registry().await {
        eprintln!("Failed to load collab registry: {err}");
        std::process::exit(1);
    }

    let app = Router::new()
        .route("/api/repo/list", get(api_repo_list))
        .route("/api/repo/file", get(api_repo_file))
        .route("/api/collab/list", get(api_collab_list))
        .route(
            "/api/collab/create",
            post(api_collab_create).layer(DefaultBodyLimit::max(MAX_JSON_BODY_BYTES)),
        )
        .route("/ws", get(ws_route))
        .fallback_service(ServeDir::new("public").append_index_html_on_directories(true))
        .with_state(state.clone());

    let port = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(8787);

    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
        .await
        .unwrap();
    println!("Listening on http://localhost:{port}");
    axum::serve(listener, app).await.unwrap();
}
