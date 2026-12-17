//! OpenAI-compatible channels. Only public metadata crosses the HTTP boundary.
use crate::{id, App, Error, Result};
use axum::{extract::{Path, State}, routing::{get, delete}, Json, Router};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, time::Duration};
use url::Url;

mod generate;
mod secrets;
#[cfg(test)]
mod tests;
pub use generate::run;

const CAPS: &[&str] = &["chat", "image", "video", "imageToVideo", "keyframes"];

#[derive(Deserialize, Serialize)]
pub struct Model {
    pub id: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

pub struct Provider {
    pub base_url: String,
    pub key: String,
    pub models: Vec<Model>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Channel {
    id: String,
    name: String,
    base_url: String,
    models: Vec<Model>,
    has_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret_ref: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Save {
    id: Option<String>,
    name: String,
    base_url: String,
    #[serde(default)]
    models: Vec<Model>,
    key: Option<String>,
}

pub fn init(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS ai_providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL,
        models TEXT NOT NULL, secret TEXT NOT NULL
    )")?;
    Ok(())
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/providers", get(list).post(save))
        .route("/providers/config", get(|| async { Json(serde_json::json!({"keyMode":secrets::MODE})) }))
        .route("/providers/{id}", delete(remove))
        .route("/providers/{id}/models", get(discover))
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(Channel, String)> {
    let models: String = r.get(3)?;
    let secret: String = r.get(4)?;
    let channel = Channel {
        id: r.get(0)?, name: r.get(1)?, base_url: r.get(2)?,
        models: serde_json::from_str(&models).map_err(|e| rusqlite::Error::FromSqlConversionFailure(
            3, rusqlite::types::Type::Text, Box::new(e)))?,
        has_key: !secret.is_empty(),
        secret_ref: (secrets::MODE == "env" && !secret.is_empty()).then(|| secret.clone()),
    };
    Ok((channel, secret))
}

fn find(db: &Connection, id: &str) -> Result<(Channel, String)> {
    db.query_row("SELECT id,name,base_url,models,secret FROM ai_providers WHERE id=?1", [id], row)
        .optional()?.ok_or_else(|| Error::not_found("渠道不存在，请重新选择"))
}

async fn list(State(app): State<App>) -> Result<Json<Vec<Channel>>> {
    let db = app.db()?;
    let mut stmt = db.prepare("SELECT id,name,base_url,models,secret FROM ai_providers ORDER BY rowid")?;
    let items = stmt.query_map([], |r| row(r).map(|(c, _)| c))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(items))
}

fn normalize(base: &str) -> Result<String> {
    let invalid = || Error::bad("请填写不含凭据、查询参数和片段的 HTTP(S) API 地址");
    let url = Url::parse(base.trim()).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https") || !url.has_host() || !url.username().is_empty()
        || url.as_str().split_once('@').is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(invalid());
    }
    let root = url.as_str().trim_end_matches('/');
    Ok(if url.path().trim_matches('/').is_empty() { format!("{root}/v1") } else { root.to_owned() })
}

async fn save(State(app): State<App>, body: axum::body::Bytes) -> Result<Json<Channel>> {
    // Never reflect a failed JSON extraction containing credentials.
    let input: Save = serde_json::from_slice(&body).map_err(|_| Error::bad("渠道格式错误"))?;
    let base = normalize(&input.base_url)?;
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 || input.models.len() > 4096 {
        return Err(Error::bad("名称需 1–80 个字符，最多保存 4096 个模型"));
    }
    let mut ids = HashSet::new();
    for m in &input.models {
        if m.id.is_empty() || m.id.len() > 256 || m.id.chars().any(char::is_whitespace)
            || !ids.insert(&m.id) || m.capabilities.is_empty()
            || !m.capabilities.iter().all(|cap| CAPS.contains(&cap.as_str())) {
            return Err(Error::bad("模型 ID 为空、重复、过长或能力配置无效"));
        }
    }
    let update = input.id.is_some();
    let (uid, old) = if let Some(uid) = input.id {
        let (channel, secret) = find(&app.db()?, &uid)?;
        if channel.base_url != base && !secret.is_empty() && input.key.is_none() {
            return Err(Error::bad("更改渠道地址后，请重新填写密钥或明确清除"));
        }
        (uid, secret)
    } else { (id(), String::new()) };
    let models = serde_json::to_string(&input.models)?;
    let new = match input.key.as_deref().map(str::trim) {
        None => old.clone(),
        Some("") => String::new(),
        Some(key) if key.len() <= 8192 && key.bytes().all(|b| b.is_ascii_graphic()) => secrets::store(key)?,
        Some(_) => return Err(Error::bad("密钥格式无效")),
    };
    let result = (|| -> Result<Channel> {
        let mut db = app.db()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if update && find(&tx, &uid)?.1 != old { return Err(Error::conflict("渠道已被另一请求更新，请重新载入")); }
        tx.execute("INSERT INTO ai_providers (id,name,base_url,models,secret) VALUES (?1,?2,?3,?4,?5)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,base_url=excluded.base_url,
            models=excluded.models,secret=excluded.secret", params![uid, name, base, models, new])?;
        let channel = find(&tx, &uid)?.0;
        tx.commit()?;
        Ok(channel)
    })();
    if new != old { secrets::forget(if result.is_ok() { &old } else { &new })?; }
    result.map(Json)
}

async fn remove(State(app): State<App>, Path(uid): Path<String>) -> Result<Json<bool>> {
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let (_, secret) = find(&tx, &uid)?;
    tx.execute("DELETE FROM ai_providers WHERE id=?1", [uid])?;
    tx.commit()?;
    secrets::forget(&secret)?;
    Ok(Json(true))
}

fn load(app: &App, uid: &str) -> Result<Provider> {
    let (channel, secret) = find(&app.db()?, uid)?;
    let key = if secret.is_empty() { String::new() } else { secrets::read(&secret)? };
    Ok(Provider { base_url: channel.base_url, key, models: channel.models })
}

pub fn provider(app: &App, provider_id: &str, model: &str, capability: &str) -> Result<Provider> {
    let p = load(app, provider_id)?;
    if !p.models.iter().any(|m| m.id == model && m.capabilities.iter().any(|s| s == capability)) {
        return Err(Error::bad("请先在渠道设置中添加该模型并开启对应能力"));
    }
    Ok(p)
}

pub fn upstream_error(status: StatusCode) -> Error {
    let description = match status.as_u16() {
        401 | 403 => "认证失败或无权限，请检查密钥和模型授权",
        402 => "渠道额度不足",
        429 => "请求受限，请检查调用频率或剩余额度",
        404 | 405 | 415 | 501 => "端点或协议不兼容，请检查渠道地址及模型能力",
        408 | 504 => "上游超时",
        500..=599 => "上游服务暂不可用",
        300..=399 => "渠道要求重定向，请填写最终地址",
        _ => "上游拒绝请求，请检查模型及参数",
    };
    Error::upstream(format!("HTTP {status} · {description}"))
}

fn network(err: reqwest::Error) -> Error {
    Error::upstream(if err.is_timeout() { "上游请求超时" } else { "网络请求失败，请检查连接与渠道地址" })
}

async fn bytes(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if chunk.len() > limit - data.len() { return Err(Error::upstream("上游响应过大")); }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

pub(crate) async fn send(request: RequestBuilder) -> Result<Response> {
    let response = request.send().await.map_err(network)?;
    let status = response.status();
    if status.is_success() { return Ok(response); }
    if matches!(status.as_u16(), 400 | 403 | 429) {
        if let Ok(body) = bytes(response, 64 * 1024).await {
            if let Ok(v) = serde_json::from_slice::<Value>(&body) {
                if matches!(v["error"]["code"].as_str().or(v["error"]["type"].as_str()),
                    Some("insufficient_quota" | "billing_hard_limit_reached" | "insufficient_balance")) {
                    return Err(Error::upstream(format!("HTTP {status} · 渠道额度不足")));
                }
            }
        }
    }
    Err(upstream_error(status))
}

async fn json_response(request: RequestBuilder, max_bytes: usize) -> Result<Value> {
    let data = bytes(send(request).await?, max_bytes).await?;
    let value: Value = serde_json::from_slice(&data).map_err(|_| Error::upstream("协议不兼容：上游未返回 JSON"))?;
    if !value["error"].is_null() { return Err(Error::upstream("渠道返回错误，请检查参数与模型授权")); }
    Ok(value)
}

impl Provider {
    pub(crate) fn auth(&self, request: RequestBuilder) -> RequestBuilder {
        if self.key.is_empty() { request } else { request.bearer_auth(&self.key) }
    }

    async fn discover(&self, client: &Client) -> Result<Vec<Model>> {
        let req = client.get(format!("{}/models", self.base_url)).timeout(Duration::from_secs(30));
        let data = json_response(self.auth(req), 4 << 20).await?;
        let rows = data["data"].as_array().ok_or_else(|| Error::upstream("协议不兼容：未返回模型列表 data"))?;
        let mut ids = HashSet::new();
        let mut models = vec![];
        for entry in rows {
            let Some(id) = entry["id"].as_str() else { continue };
            if id.is_empty() || id.len() > 256 || id.chars().any(char::is_whitespace) || !ids.insert(id)
                || (!self.key.is_empty() && id.contains(&self.key)) { continue; }
            let caps = &entry["capabilities"];
            let capabilities = CAPS.iter().copied().filter(|&c| caps[c] == true ||
                caps.as_array().is_some_and(|a| a.iter().any(|v| v == c))).map(str::to_owned).collect();
            models.push(Model { id: id.to_owned(), capabilities });
        }
        Ok(models)
    }
}

async fn discover(State(app): State<App>, Path(uid): Path<String>) -> Result<Json<Vec<Model>>> {
    load(&app, &uid)?.discover(&app.client).await.map(Json)
}
