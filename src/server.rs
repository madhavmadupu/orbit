//! The local web server the UI talks to.
//!
//! It listens on 127.0.0.1 only. Every API call must carry the per-launch
//! token in an `x-supergravity-token` header, and the Host header must name the local
//! address, so other web pages open in the browser cannot drive the agents
//! (a custom header forces a CORS preflight that this server never approves,
//! and the Host check stops DNS-rebinding).

use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::stream::{self, Stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_stream::wrappers::BroadcastStream;

use crate::config::CredentialSource;
use crate::manager::{ConvPatch, Manager, NewConversation};
use crate::providers::ProviderKind;
use crate::workspace;

#[derive(Clone)]
pub struct AppState {
    pub manager: Arc<Manager>,
    pub token: String,
    pub port: u16,
}

pub struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        ApiError(StatusCode::BAD_REQUEST, format!("{e:#}"))
    }
}

type ApiResult<T> = Result<T, ApiError>;

fn not_found() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, "Not found".into())
}

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/api/providers", get(providers))
        .route("/api/providers/refresh", post(providers_refresh))
        .route("/api/settings", get(get_settings).put(put_settings))
        .route("/api/workspaces", get(list_workspaces).post(add_workspace).delete(remove_workspace))
        .route("/api/usage", get(usage))
        .route("/api/conversations", get(list_conversations).post(create_conversation))
        .route(
            "/api/conversations/{id}",
            get(get_conversation).patch(patch_conversation).delete(delete_conversation),
        )
        .route("/api/conversations/{id}/stream", get(stream_conversation))
        .route("/api/conversations/{id}/messages", post(send_message))
        .route("/api/conversations/{id}/interrupt", post(interrupt))
        .route("/api/conversations/{id}/permissions/{req}", post(respond_permission))
        .route("/api/inbox/stream", get(inbox_stream))
        .route("/api/fs/list", get(fs_list))
        .route("/api/fs/file", get(fs_file))
        .route("/api/git/status", get(git_status))
        .route("/api/git/diff", get(git_diff))
        .layer(middleware::from_fn_with_state(state.clone(), require_token));

    Router::new()
        .route("/", get(index))
        .route("/app.js", get(app_js))
        .route("/style.css", get(style_css))
        .route("/favicon.svg", get(favicon))
        .merge(api)
        .layer(middleware::from_fn_with_state(state.clone(), check_host))
        .with_state(state)
}

async fn check_host(State(s): State<AppState>, req: Request, next: Next) -> Response {
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    let ok = [format!("127.0.0.1:{}", s.port), format!("localhost:{}", s.port), format!("[::1]:{}", s.port)]
        .iter()
        .any(|h| h == host);
    if !ok {
        return (StatusCode::FORBIDDEN, "Unexpected Host header").into_response();
    }
    next.run(req).await
}

async fn require_token(State(s): State<AppState>, req: Request, next: Next) -> Response {
    let given = req.headers().get("x-supergravity-token").and_then(|h| h.to_str().ok()).unwrap_or("");
    if !constant_time_eq(given.as_bytes(), s.token.as_bytes()) {
        return ApiError(StatusCode::UNAUTHORIZED, "Missing or wrong Supergravity token. Open the link Supergravity printed when it started.".into())
            .into_response();
    }
    next.run(req).await
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn asset(body: &'static str, ctype: &'static str) -> Response {
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, ctype.parse().unwrap());
    h.insert(header::CACHE_CONTROL, "no-cache".parse().unwrap());
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
            .parse()
            .unwrap(),
    );
    h.insert("x-frame-options", "DENY".parse().unwrap());
    h.insert("referrer-policy", "no-referrer".parse().unwrap());
    (h, body).into_response()
}

async fn index() -> Response {
    asset(include_str!("../ui/index.html"), "text/html; charset=utf-8")
}
async fn app_js() -> Response {
    asset(include_str!("../ui/app.js"), "text/javascript; charset=utf-8")
}
async fn style_css() -> Response {
    asset(include_str!("../ui/style.css"), "text/css; charset=utf-8")
}
async fn favicon() -> Response {
    asset(include_str!("../ui/favicon.svg"), "image/svg+xml")
}

async fn providers(State(s): State<AppState>) -> Json<Value> {
    Json(json!(s.manager.detection(false).await))
}

async fn providers_refresh(State(s): State<AppState>) -> Json<Value> {
    Json(json!(s.manager.detection(true).await))
}

/// Settings without key values: the UI only learns whether a key is saved.
fn public_settings(m: &Manager) -> Value {
    let st = m.settings.read().unwrap();
    let providers: serde_json::Map<String, Value> = ProviderKind::ALL
        .iter()
        .map(|k| {
            let p = st.provider(*k);
            (
                serde_json::to_value(k).unwrap().as_str().unwrap().to_string(),
                json!({
                    "source": p.source,
                    "has_api_key": p.api_key.as_deref().is_some_and(|k| !k.is_empty()),
                    "binary": p.binary,
                    "default_model": p.default_model,
                }),
            )
        })
        .collect();
    json!({ "providers": providers, "workspaces": st.workspaces, "default_provider": st.default_provider })
}

async fn get_settings(State(s): State<AppState>) -> Json<Value> {
    Json(public_settings(&s.manager))
}

#[derive(Deserialize)]
struct ProviderUpdate {
    source: Option<CredentialSource>,
    /// Some("") clears the key; None leaves it.
    api_key: Option<String>,
    binary: Option<String>,
    default_model: Option<String>,
}

#[derive(Deserialize)]
struct SettingsUpdate {
    #[serde(default)]
    providers: std::collections::BTreeMap<ProviderKind, ProviderUpdate>,
}

async fn put_settings(State(s): State<AppState>, Json(u): Json<SettingsUpdate>) -> ApiResult<Json<Value>> {
    {
        let mut st = s.manager.settings.write().unwrap();
        for (k, pu) in u.providers {
            let e = st.providers.entry(k).or_default();
            if let Some(src) = pu.source {
                e.source = src;
            }
            if let Some(key) = pu.api_key {
                let key = key.trim().to_string();
                e.api_key = if key.is_empty() { None } else { Some(key) };
            }
            if let Some(b) = pu.binary {
                e.binary = Some(b.trim().to_string()).filter(|b| !b.is_empty());
            }
            if let Some(m) = pu.default_model {
                e.default_model = Some(m.trim().to_string()).filter(|m| !m.is_empty() && m != "default");
            }
        }
    }
    s.manager.save_settings()?;
    s.manager.detection(true).await;
    Ok(Json(public_settings(&s.manager)))
}

async fn list_workspaces(State(s): State<AppState>) -> Json<Value> {
    let ws = s.manager.settings.read().unwrap().workspaces.clone();
    let home = dirs::home_dir().map(|h| h.display().to_string());
    Json(json!({ "workspaces": ws, "home": home }))
}

#[derive(Deserialize)]
struct WorkspaceBody {
    path: String,
}

async fn add_workspace(State(s): State<AppState>, Json(b): Json<WorkspaceBody>) -> ApiResult<Json<Value>> {
    let p = s.manager.add_workspace(&b.path)?;
    Ok(Json(json!({ "path": p })))
}

async fn remove_workspace(State(s): State<AppState>, Json(b): Json<WorkspaceBody>) -> ApiResult<Json<Value>> {
    s.manager.settings.write().unwrap().workspaces.retain(|w| w != &b.path);
    s.manager.save_settings()?;
    Ok(Json(json!({ "ok": true })))
}

async fn usage(State(s): State<AppState>) -> Json<Value> {
    Json(s.manager.usage())
}

async fn list_conversations(State(s): State<AppState>) -> Json<Value> {
    Json(json!(s.manager.list()))
}

async fn create_conversation(State(s): State<AppState>, Json(b): Json<NewConversation>) -> ApiResult<Json<Value>> {
    let m = s.manager.create(b).await?;
    Ok(Json(json!(m)))
}

async fn get_conversation(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let c = s.manager.get(&id).ok_or_else(not_found)?;
    Ok(Json(json!({ "meta": c.meta(), "events": c.events_after(0) })))
}

async fn patch_conversation(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(p): Json<ConvPatch>,
) -> ApiResult<Json<Value>> {
    Ok(Json(json!(s.manager.patch(&id, p)?)))
}

async fn delete_conversation(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    s.manager.delete(&id).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct MessageBody {
    text: String,
}

async fn send_message(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<MessageBody>,
) -> ApiResult<Json<Value>> {
    s.manager.send(&id, &b.text).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn interrupt(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    s.manager.interrupt(&id).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct PermissionBody {
    allow: bool,
    #[serde(default)]
    always: bool,
    /// Sent to the agent with a denial, so it knows what to do instead.
    #[serde(default)]
    message: Option<String>,
}

async fn respond_permission(
    State(s): State<AppState>,
    Path((id, req)): Path<(String, String)>,
    Json(b): Json<PermissionBody>,
) -> ApiResult<Json<Value>> {
    s.manager.respond(&id, &req, b.allow, b.always, b.message.as_deref()).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct StreamQuery {
    #[serde(default)]
    after: u64,
}

/// History after `after`, then live events. Subscribing before reading the
/// history means nothing falls in the gap; duplicates are dropped by seq.
async fn stream_conversation(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<StreamQuery>,
) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    let c = s.manager.get(&id).ok_or_else(not_found)?;
    let rx = c.tx.subscribe();
    let history = c.events_after(q.after);
    let mut last = history.last().map(|e| e.seq).unwrap_or(q.after);
    let hist = stream::iter(history.into_iter().map(|e| Ok(SseEvent::default().data(json!(e).to_string()))));
    let live = BroadcastStream::new(rx).filter_map(move |r| {
        let out = match r {
            Ok(env) if env.seq == 0 || env.seq > last => {
                if env.seq > 0 {
                    last = env.seq;
                }
                Some(Ok(SseEvent::default().data(json!(env).to_string())))
            }
            Ok(_) => None,
            // The UI fell behind; tell it to reload.
            Err(_) => Some(Ok(SseEvent::default().event("resync").data("{}"))),
        };
        futures::future::ready(out)
    });
    Ok(Sse::new(hist.chain(live)).keep_alive(KeepAlive::default()))
}

async fn inbox_stream(State(s): State<AppState>) -> Sse<impl Stream<Item = Result<SseEvent, Infallible>>> {
    let rx = s.manager.inbox.subscribe();
    let live = BroadcastStream::new(rx).filter_map(|r| {
        futures::future::ready(match r {
            Ok(v) => Some(Ok(SseEvent::default().data(v.to_string()))),
            Err(_) => Some(Ok(SseEvent::default().event("resync").data("{}"))),
        })
    });
    Sse::new(live).keep_alive(KeepAlive::default())
}

#[derive(Deserialize)]
struct FsQuery {
    workspace: String,
    #[serde(default)]
    path: String,
}

/// Only folders that are saved workspaces may be browsed.
fn known_workspace(s: &AppState, w: &str) -> ApiResult<PathBuf> {
    let st = s.manager.settings.read().unwrap();
    let known = st.workspaces.iter().any(|x| x == w) || s.manager.list().iter().any(|c| c.workspace == w);
    if !known {
        return Err(ApiError(StatusCode::FORBIDDEN, "Not a workspace Supergravity knows.".into()));
    }
    Ok(PathBuf::from(w))
}

async fn fs_list(State(s): State<AppState>, Query(q): Query<FsQuery>) -> ApiResult<Json<Value>> {
    let w = known_workspace(&s, &q.workspace)?;
    Ok(Json(json!(workspace::list_dir(&w, &q.path)?)))
}

async fn fs_file(State(s): State<AppState>, Query(q): Query<FsQuery>) -> ApiResult<Json<Value>> {
    let w = known_workspace(&s, &q.workspace)?;
    let rel = relative_to(&w, &q.path);
    Ok(Json(json!(workspace::read_file(&w, &rel)?)))
}

async fn git_status(State(s): State<AppState>, Query(q): Query<FsQuery>) -> ApiResult<Json<Value>> {
    let w = known_workspace(&s, &q.workspace)?;
    Ok(Json(json!(workspace::status(&w).await)))
}

async fn git_diff(State(s): State<AppState>, Query(q): Query<FsQuery>) -> ApiResult<Json<Value>> {
    let w = known_workspace(&s, &q.workspace)?;
    let rel = relative_to(&w, &q.path);
    Ok(Json(json!({ "path": rel, "diff": workspace::diff(&w, &rel).await? })))
}

/// Agents report absolute paths; the panel works with workspace-relative ones.
fn relative_to(w: &std::path::Path, p: &str) -> String {
    let pb = PathBuf::from(p);
    if pb.is_absolute() {
        if let Ok(root) = std::fs::canonicalize(w) {
            let abs = std::fs::canonicalize(&pb).unwrap_or(pb.clone());
            if let Ok(r) = abs.strip_prefix(&root) {
                return r.to_string_lossy().replace('\\', "/");
            }
        }
    }
    p.to_string()
}
