mod ingest;
mod media;
mod process;
#[cfg(test)]
mod tests;

pub use ingest::{ingest, ingest_generated};
pub use process::process;
use crate::{App, Asset, Error, Result};
use axum::{
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderValue}, response::{IntoResponse, Response}, routing, Json, Router,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use tower_http::services::ServeFile;

pub fn init(db: &Connection) -> Result<()> {
    db.execute_batch("
        CREATE TABLE IF NOT EXISTS assets(
            id TEXT PRIMARY KEY, hash TEXT NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL,
            name TEXT GENERATED ALWAYS AS (json_extract(data,'$.name')) STORED,
            source TEXT GENERATED ALWAYS AS (json_extract(data,'$.source')) STORED,
            created INTEGER GENERATED ALWAYS AS (json_extract(data,'$.createdAt')) STORED,
            kind TEXT GENERATED ALWAYS AS (json_extract(data,'$.kind')) STORED,
            job_id TEXT, result_index INTEGER, UNIQUE(job_id,result_index));
        CREATE INDEX IF NOT EXISTS assets_hash ON assets(hash);
        CREATE INDEX IF NOT EXISTS assets_created ON assets(created DESC);
        CREATE INDEX IF NOT EXISTS assets_kind_created ON assets(kind,created);
        CREATE UNIQUE INDEX IF NOT EXISTS imported_hash ON assets(hash) WHERE source='import';
        CREATE VIRTUAL TABLE IF NOT EXISTS asset_search USING fts5(name, tags, tokenize='trigram');
        CREATE TRIGGER IF NOT EXISTS asset_add AFTER INSERT ON assets BEGIN
            INSERT INTO asset_search(rowid,name,tags) VALUES(new.rowid,new.name,json_extract(new.data,'$.tags'));
        END;
        CREATE TRIGGER IF NOT EXISTS asset_update AFTER UPDATE OF data ON assets BEGIN
            UPDATE asset_search SET name=new.name,tags=json_extract(new.data,'$.tags') WHERE rowid=new.rowid;
        END;
        CREATE TRIGGER IF NOT EXISTS asset_remove AFTER DELETE ON assets BEGIN
            DELETE FROM asset_search WHERE rowid=old.rowid;
        END;")?;
    Ok(())
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/assets", routing::get(list).post(ingest::upload)
            .layer(DefaultBodyLimit::max(ingest::MAX_BYTES as usize + 65536)))
        .route("/assets/{id}", routing::get(one).put(tags).delete(remove))
        .route("/assets/{id}/process", routing::post(process_route))
        .route("/assets/{id}/{variant}", routing::get(serve))
}

pub fn exists(db: &Connection, id: &str) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM assets WHERE id=?)", [id], |r| r.get(0))?)
}

pub fn metadata(db: &Connection, id: &str) -> Result<Asset> {
    let data: String = db.query_row("SELECT data FROM assets WHERE id=?", [id], |r| r.get(0))
        .optional()?.ok_or_else(|| Error::not_found("找不到素材"))?;
    Ok(serde_json::from_str(&data)?)
}

pub fn get(app: &App, id: &str) -> Result<Asset> { metadata(&app.db()?, id) }

fn object(app: &App, db: &Connection, id: &str) -> Result<(PathBuf, String)> {
    let (hash, mime): (String, String) = db.query_row("SELECT hash,mime FROM assets WHERE id=?", [id],
        |r| Ok((r.get(0)?, r.get(1)?))).optional()?.ok_or_else(|| Error::not_found("找不到素材"))?;
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::internal("素材索引异常"));
    }
    Ok((app.dir.join("objects").join(hash), mime))
}

pub fn path(app: &App, id: &str) -> Result<PathBuf> { Ok(object(app, &app.db()?, id)?.0) }

async fn one(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Asset>> {
    Ok(Json(get(&app, &id)?))
}

async fn process_route(State(app): State<App>, Path(id): Path<String>, Json(mut params): Json<Value>) -> Result<Json<crate::jobs::Job>> {
    if !params.is_object() { return Err(Error::bad("媒体处理参数格式无效")); }
    params["assetId"] = Value::String(id);
    process::validate_process(params.clone())?;
    let request_id = crate::id();
    crate::jobs::submit(&app, "process", params, &request_id).await.map(Json)
}

async fn serve(State(app): State<App>, Path((id, variant)): Path<(String, String)>, req: Request) -> Result<Response> {
    let (file, mime) = object(&app, &app.db()?, &id)?;
    let (file, mime) = match variant.as_str() {
        "file" => (file, mime.as_str()),
        "thumb" => (file.with_extension("jpg"), "image/jpeg"),
        "proxy" => (file.with_extension("mp4"), "video/mp4"),
        _ => return Err(Error::not_found("未知素材版本")),
    };
    let response = ServeFile::new(file).try_call(req).await?;
    let mut response = response.into_response();
    if response.status().is_success() {
        response.headers_mut().insert(header::CONTENT_TYPE,
            HeaderValue::from_str(mime).map_err(|_| Error::internal("媒体类型无效"))?);
    }
    Ok(response)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Filter {
    q: String, kind: String, source: String, sort: String, offset: i64, limit: Option<i64>,
}

fn page(db: &Connection, f: Filter) -> Result<(Vec<Asset>, i64)> {
    let order = match f.sort.as_str() {
        "" | "newest" => "created DESC,rowid DESC",
        "oldest" => "created,rowid",
        "name" => "name COLLATE NOCASE,rowid",
        "size" => "json_extract(data,'$.size') DESC,rowid DESC",
        "duration" => "json_extract(data,'$.durationMs') DESC,rowid DESC",
        _ => return Err(Error::bad("未知排序方式")),
    };
    let limit = f.limit.unwrap_or(48);
    let q = f.q.trim();
    if f.offset < 0 || !(1..=200).contains(&limit) || q.len() > 512 || q.contains('\0') {
        return Err(Error::bad("分页或搜索参数无效"));
    }
    let mut filter = String::from("FROM assets WHERE (?2='' OR source=?2)");
    if !f.kind.is_empty() { filter.push_str(" AND kind=?1"); }
    // FTS5 trigram has no tokens for one- or two-character CJK searches.
    let term = if q.chars().count() >= 3 {
        filter.push_str(" AND rowid IN (SELECT rowid FROM asset_search WHERE asset_search MATCH ?3)");
        format!("\"{}\"", q.replace('"', "\"\""))
    } else {
        filter.push_str(" AND (?3='' OR instr(lower(name),lower(?3)) OR instr(lower(json_extract(data,'$.tags')),lower(?3)))");
        q.to_owned()
    };
    let total = if q.is_empty() && f.source.is_empty() && f.kind.is_empty() {
        db.query_row("SELECT count(*) FROM assets", [], |r| r.get(0))?
    } else {
        db.query_row(&format!("SELECT count(*) {filter}"), params![f.kind,f.source,term], |r| r.get(0))?
    };
    let mut stmt = db.prepare(&format!("SELECT data {filter} ORDER BY {order} LIMIT ?4 OFFSET ?5"))?;
    let mut rows = stmt.query(params![f.kind,f.source,term,limit,f.offset])?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? { items.push(serde_json::from_str(&row.get::<_, String>(0)?)?); }
    Ok((items, total))
}

pub fn search(app: &App, query: &str, limit: i64) -> Result<Vec<Asset>> {
    Ok(page(&app.db()?, Filter { q: query.into(), limit: Some(limit), ..Default::default() })?.0)
}

async fn list(State(app): State<App>, Query(filter): Query<Filter>) -> Result<Json<Value>> {
    let db = app.db()?;
    let (items, total) = page(&db, filter)?;
    Ok(Json(json!({"items":items,"total":total})))
}

#[derive(Deserialize)]
struct Tags { tags: Vec<String> }

async fn tags(State(app): State<App>, Path(id): Path<String>, Json(input): Json<Tags>) -> Result<Json<Asset>> {
    if input.tags.len() > 32 { return Err(Error::bad("最多 32 个标签")); }
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut asset = metadata(&tx, &id)?;
    asset.tags.clear();
    for tag in input.tags {
        let tag = tag.trim();
        if tag.is_empty() || tag.chars().count() > 48 || tag.chars().any(char::is_control) {
            return Err(Error::bad("标签长度需为 1–48 个字符"));
        }
        if !asset.tags.iter().any(|v| v == tag) { asset.tags.push(tag.into()); }
    }
    tx.execute("UPDATE assets SET data=? WHERE id=?", params![serde_json::to_string(&asset)?,id])?;
    tx.commit()?;
    Ok(Json(asset))
}

async fn remove(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>> {
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let file = object(&app, &tx, &id)?.0;
    if tx.query_row("SELECT EXISTS(SELECT 1 FROM project_assets WHERE asset_id=?1
        UNION ALL SELECT 1 FROM job_assets WHERE asset_id=?1)", [&id], |r| r.get::<_, bool>(0))? {
        return Err(Error::conflict("素材仍被项目或任务引用"));
    }
    tx.execute("DELETE FROM assets WHERE id=?", [&id])?;
    tx.commit()?;
    // Recheck under a writer lock after commit. A failed commit must never orphan a live row.
    let gc = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let hash = file.file_name().and_then(|s| s.to_str()).ok_or_else(|| Error::internal("素材索引异常"))?;
    if !gc.query_row("SELECT EXISTS(SELECT 1 FROM assets WHERE hash=?)", [hash], |r| r.get::<_, bool>(0))? {
        for path in [file.with_extension("jpg"), file.with_extension("mp4"), file] {
            if let Err(err) = std::fs::remove_file(path) {
                if err.kind() != std::io::ErrorKind::NotFound { return Err(err.into()); }
            }
        }
    }
    Ok(Json(json!({"ok":true})))
}
