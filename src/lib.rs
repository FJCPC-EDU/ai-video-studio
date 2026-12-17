mod ai;
mod assets;
mod assistant;
pub mod jobs;
mod projects;
mod render;

pub use jobs::{Job, JobContext};
pub use projects::{Asset, Clip, Project, Track};
use axum::{extract::{Request, State}, http::{header, StatusCode}, middleware::{self, Next}, response::{IntoResponse, Response}, routing::{get, post}, Json, Router};
use rusqlite::Connection;
use serde_json::json;
use std::{path::PathBuf, sync::Arc, time::{Duration, SystemTime, UNIX_EPOCH}};
use tokio::sync::Semaphore;
use tower_http::services::ServeDir;

pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct Error { pub status: StatusCode, pub message: String }
impl Error {
    pub fn bad(msg: impl Into<String>) -> Self { Self { status: StatusCode::BAD_REQUEST, message: msg.into() } }
    pub fn not_found(msg: impl Into<String>) -> Self { Self { status: StatusCode::NOT_FOUND, message: msg.into() } }
    pub fn conflict(msg: impl Into<String>) -> Self { Self { status: StatusCode::CONFLICT, message: msg.into() } }
    pub fn internal(msg: impl Into<String>) -> Self { Self { status: StatusCode::INTERNAL_SERVER_ERROR, message: msg.into() } }
    pub fn upstream(msg: impl Into<String>) -> Self { Self { status: StatusCode::BAD_GATEWAY, message: msg.into() } }
}
impl From<std::io::Error> for Error { fn from(e: std::io::Error) -> Self { Self::internal(format!("文件或进程错误 · {e}")) } }
impl From<rusqlite::Error> for Error { fn from(e: rusqlite::Error) -> Self { Self::internal(format!("数据库错误 · {e}")) } }
impl From<serde_json::Error> for Error { fn from(_: serde_json::Error) -> Self { Self::bad("数据格式无效") } }
impl From<reqwest::Error> for Error { fn from(e: reqwest::Error) -> Self { Self::upstream(if e.is_timeout() { "请求超时" } else { "网络请求失败" }) } }
impl IntoResponse for Error {
    fn into_response(self) -> Response { (self.status, Json(json!({"error": self.message}))).into_response() }
}
pub fn id() -> String { uuid::Uuid::new_v4().to_string() }
pub fn now() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64 }

#[derive(Clone)]
pub struct App {
    pub dir: Arc<PathBuf>, pub ffmpeg: PathBuf, pub ffprobe: PathBuf,
    pub client: reqwest::Client, pub media_slots: Arc<Semaphore>,
    queue: Arc<jobs::Queue>, token: Arc<str>, cookie: Arc<str>,
}
impl App {
    pub fn db(&self) -> Result<Connection> {
        let db = Connection::open(self.dir.join("studio.sqlite3"))?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "foreign_keys", true)?;
        Ok(db)
    }
    fn open(dir: PathBuf, tools: PathBuf, token: String) -> Result<Self> {
        if token.trim().is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) { return Err(Error::bad("STUDIO_TOKEN 需为非空 ASCII 字符串且不含空格")); }
        std::fs::create_dir_all(dir.join("objects"))?;
        let binary = |name: &str| tools.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        let app = Self {
            dir: Arc::new(dir), ffmpeg: binary("ffmpeg"), ffprobe: binary("ffprobe"),
            client: reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(20)).build()?,
            media_slots: Arc::new(Semaphore::new(2)), queue: Default::default(),
            token: token.into(), cookie: format!("studio_{}={}", &id()[..8], id()).into(),
        };
        let mut db = app.db()?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        let tx = db.transaction()?;
        if tx.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))? > 1 { return Err(Error::conflict("数据库版本高于当前应用，请升级")); }
        projects::init(&tx)?;
        jobs::init(&tx)?;
        assets::init(&tx)?;
        ai::init(&tx)?;
        assistant::init(&tx)?;
        tx.pragma_update(None, "user_version", 1)?;
        tx.commit()?;
        Ok(app)
    }
}

async fn auth(State(app): State<App>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let bearer = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
    let cookie = headers.get_all(header::COOKIE).iter().filter_map(|h| h.to_str().ok())
        .any(|h| h.split(';').any(|p| p.trim() == app.cookie.as_ref()));
    let same_site = headers.get("sec-fetch-site").is_none_or(|v| v == "same-origin" || v == "none");
    if bearer != Some(app.token.as_ref()) && !(cookie && same_site && bearer.is_none()) {
        return (StatusCode::UNAUTHORIZED, Json(json!({"error":"连接凭据无效或已过期"}))).into_response();
    }
    let mut response = next.run(req).await;
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("private, no-store"));
    response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS, header::HeaderValue::from_static("nosniff"));
    response
}
async fn session(State(app): State<App>) -> impl IntoResponse {
    ([(header::SET_COOKIE, format!("{}; Path=/api; HttpOnly; SameSite=Strict", app.cookie))], Json(json!({"ok":true})))
}
async fn check_session() -> impl IntoResponse { Json(json!({"ok":true})) }
pub async fn serve(listener: tokio::net::TcpListener, dir: PathBuf, web: PathBuf, tools: PathBuf, token: String) -> Result<()> {
    let app = App::open(dir, tools, token)?;
    let api = Router::new().route("/session", post(session).get(check_session)).merge(projects::routes()).merge(jobs::routes())
        .merge(assets::routes()).merge(ai::routes()).merge(assistant::routes())
        .route_layer(middleware::from_fn_with_state(app.clone(), auth));
    let router = Router::new().route("/health", get(|| async { Json(json!({"ok":true})) }))
        .nest("/api", api).fallback_service(ServeDir::new(web)).with_state(app.clone());
    let _workers = jobs::start(app);
    axum::serve(listener, router).await?;
    Ok(())
}
