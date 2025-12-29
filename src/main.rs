use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use atomicwrites::{AtomicFile, OverwriteBehavior};
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::DefaultBodyLimit;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use axum_embed::ServeEmbed;
use clap::Parser;
use loro::{ExportMode, LoroDoc};
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::process::Command;
use tokio::sync::{broadcast, Mutex};

const MAX_TEXT_BYTES: u64 = 1_000_000;
const MAX_JSON_BODY_BYTES: usize = 256_000;
const WS_MAX_PAYLOAD_BYTES: usize = 2_000_000;
const MAX_COLLAB_PATH_BYTES: usize = 512;

#[derive(RustEmbed, Clone)]
#[folder = "public/"]
#[exclude = "*.map"]
struct Assets;

/// Buyan - Collaborative editing server
#[derive(Parser, Debug)]
#[command(name = "buyan", version, about)]
struct Args {
    /// Repository directory to serve
    #[arg(default_value = ".")]
    directory: PathBuf,

    /// Port to listen on
    #[arg(short, long, default_value_t = 8787)]
    port: u16,

    /// Address to bind to
    #[arg(short, long, default_value = "0.0.0.0")]
    bind: String,

    /// Path to collab registry file
    #[arg(short, long)]
    registry: Option<PathBuf>,

    /// Run without repository (collab-only mode)
    #[arg(long)]
    no_repo: bool,
}

type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug, thiserror::Error)]
enum ApiError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Internal(String),
    #[error("{0}")]
    PayloadTooLarge(String),
}

impl ApiError {
    fn status(&self) -> StatusCode {
        match self {
            Self::BadRequest(_) => StatusCode::BAD_REQUEST,
            Self::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
            Self::PayloadTooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
        }
    }

    fn bad_request(msg: impl Into<String>) -> Self {
        Self::BadRequest(msg.into())
    }

    fn internal(msg: impl Into<String>) -> Self {
        Self::Internal(msg.into())
    }

    fn payload_too_large(msg: impl Into<String>) -> Self {
        Self::PayloadTooLarge(msg.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status(), Json(json!({ "error": self.to_string() }))).into_response()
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
    tx: broadcast::Sender<Vec<u8>>,
}

struct InnerState {
    collab_files: BTreeSet<String>,
    rooms: HashMap<String, Room>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct CollabRegistry {
    #[serde(default)]
    files: BTreeSet<String>,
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
    if p.len() > MAX_COLLAB_PATH_BYTES {
        return Err("path too long".to_string());
    }
    if p.chars().any(|c| c.is_control()) {
        return Err("path contains control characters".to_string());
    }
    Ok(p)
}

async fn read_collab_registry_file(path: &Path) -> Result<CollabRegistry, String> {
    match tokio::fs::read_to_string(path).await {
        Ok(raw) => {
            let parsed: CollabRegistry = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            Ok(parsed)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(CollabRegistry::default()),
        Err(err) => Err(err.to_string()),
    }
}

fn write_collab_registry_file(path: &Path, files: &BTreeSet<String>) -> Result<(), String> {
    let body = serde_json::to_string_pretty(&CollabRegistry {
        files: files.clone(),
    })
    .map_err(|e| e.to_string())?
        + "\n";

    let af = AtomicFile::new(path, OverwriteBehavior::AllowOverwrite);
    af.write(|f| f.write_all(body.as_bytes()))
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
        return Err(format!("git ls-files failed: {}", stderr.trim()));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    Ok(stdout.lines().filter(|s| !s.is_empty()).map(Into::into).collect())
}

async fn read_repo_text_file(repo_dir: &Path, rel_path: &str) -> ApiResult<String> {
    let safe = parse_relative_posix_path(rel_path).map_err(ApiError::bad_request)?;
    let abs_path = repo_dir.join(&safe);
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
        let registry = read_collab_registry_file(&self.registry_path).await?;
        let mut inner = self.inner.lock().await;
        inner.collab_files.clear();
        for p in registry.files {
            if let Ok(validated) = validate_collab_path(&p) {
                inner.collab_files.insert(validated);
            }
        }
        Ok(())
    }

    fn persist_registry_locked(inner: &InnerState, path: &Path) -> Result<(), String> {
        write_collab_registry_file(path, &inner.collab_files)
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
    let inserted = inner.collab_files.insert(collab_path);
    if inserted {
        if let Err(err) = AppState::persist_registry_locked(&inner, &state.registry_path) {
            return Err(ApiError::bad_request(err));
        }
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
    let snapshot_msg = rmp_serde::to_vec_named(&WsMessage { r#type: "snapshot".into(), data: snapshot }).unwrap_or_default();
    let _ = socket.send(Message::Binary(snapshot_msg.into())).await;

    loop {
        tokio::select! {
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { break };
                if let Message::Binary(raw) = msg {
                    let Ok(msg) = rmp_serde::from_slice::<WsMessage>(&raw) else { continue };
                    if msg.r#type != "update" { continue; }
                    {
                        let doc = doc.lock().await;
                        if doc.import(&msg.data).is_err() { continue; }
                    }
                    let _ = room.tx.send(raw.to_vec());
                }
            }
            recv = room_rx.recv() => {
                let Ok(msg) = recv else { continue };
                if socket.send(Message::Binary(msg.into())).await.is_err() { break; }
            }
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct WsMessage {
    r#type: String,
    #[serde(with = "serde_bytes")]
    data: Vec<u8>,
}

#[tokio::main]
async fn main() {
    let args = Args::parse();

    let repo_dir = if args.no_repo {
        None
    } else {
        let path = if args.directory.is_absolute() {
            args.directory.clone()
        } else {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(&args.directory)
        };
        Some(path)
    };

    let registry_path = args.registry.unwrap_or_else(|| {
        repo_dir
            .as_ref()
            .map(|d| d.join("collab.json"))
            .unwrap_or_else(|| PathBuf::from("./collab.json"))
    });

    let state = AppState::new(repo_dir, registry_path);

    if let Err(err) = state.load_registry().await {
        eprintln!("Failed to load collab registry: {err}");
        std::process::exit(1);
    }

    let serve_assets = ServeEmbed::<Assets>::new();

    let app = Router::new()
        .route("/api/repo/list", get(api_repo_list))
        .route("/api/repo/file", get(api_repo_file))
        .route("/api/collab/list", get(api_collab_list))
        .route(
            "/api/collab/create",
            post(api_collab_create).layer(DefaultBodyLimit::max(MAX_JSON_BODY_BYTES)),
        )
        .route("/ws", get(ws_route))
        .fallback_service(serve_assets)
        .with_state(state.clone());

    let addr = format!("{}:{}", args.bind, args.port);
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| {
            eprintln!("Failed to bind to {}: {}", addr, e);
            std::process::exit(1);
        });
    println!("Buyan listening on http://{}", addr);
    axum::serve(listener, app).await.unwrap();
}
