use super::media;
use crate::{id, App, Asset, Error, Result};
use axum::extract::{Multipart, State};
use axum::Json;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

pub(super) const MAX_BYTES: u64 = 20 * 1024 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 160;

pub(super) fn clean_name(name: &str) -> Result<String> {
    let normalized = name.replace('\\', "/");
    let leaf = normalized.rsplit('/').next().unwrap_or("").trim();
    if leaf.is_empty() || leaf.chars().count() > MAX_NAME_CHARS || leaf.chars().any(char::is_control) {
        return Err(Error::bad("文件名无效或超过 160 个字符"));
    }
    Ok(leaf.to_owned())
}

fn valid_source(source: &str) -> bool {
    matches!(source, "import" | "generate" | "chat" | "skill" | "process" | "export")
}

pub(super) async fn insert(app: &App, file: PathBuf, name: String, source: String, cancel: Option<&tokio_util::sync::CancellationToken>) -> Result<Asset> {
    let name = clean_name(&name)?;
    if !valid_source(&source) { return Err(Error::bad("素材来源无效")); }
    let info = media::inspect(app, &file, cancel).await?;
    let hash = hash_file(&file).await?;
    let objects = app.dir.join("objects");
    tokio::fs::create_dir_all(&objects).await?;
    let object = objects.join(&hash);
    if tokio::fs::try_exists(&object).await? {
        let _ = tokio::fs::remove_file(&file).await;
    } else if let Err(e) = tokio::fs::rename(&file, &object).await {
        if !tokio::fs::try_exists(&object).await? { return Err(e.into()); }
        let _ = tokio::fs::remove_file(&file).await;
    }
    let _slot = if let Some(token) = cancel {
        tokio::select! { biased; _ = token.cancelled() => return Err(Error::conflict("媒体处理已取消")), permit = app.media_slots.clone().acquire_owned() => permit.map_err(|_| Error::internal("媒体服务已关闭"))? }
    } else {
        app.media_slots.clone().acquire_owned().await.map_err(|_| Error::internal("媒体服务已关闭"))?
    };
    let (thumb, proxy, waveform) = media::derive(app, &object, &info, cancel).await?;
    let mut info = info;
    info.waveform = waveform;

    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if source == "import" {
        let existing: Option<String> = tx.query_row("SELECT data FROM assets WHERE hash=? AND source='import'", [&hash], |r| r.get(0)).optional()?;
        if let Some(data) = existing {
            let asset: Asset = serde_json::from_str(&data)?;
            tx.commit()?;
            return Ok(asset);
        }
    }
    let mime = info.mime.clone();
    let asset = media::asset(id(), name, source, info, thumb, proxy);
    tx.execute("INSERT INTO assets(id,hash,mime,data) VALUES(?1,?2,?3,?4)",
        params![asset.id, hash, mime, serde_json::to_string(&asset)?])?;
    tx.commit()?;
    Ok(asset)
}

async fn hash_file(path: &Path) -> Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    if tokio::fs::metadata(path).await?.len() > MAX_BYTES { return Err(Error::bad("文件超过 20 GiB 限制")); }
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let n = tokio::io::AsyncReadExt::read(&mut file, &mut buffer).await?;
        if n == 0 { break; }
        hash.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

/// Takes ownership of `file`; the caller's temporary is removed after ingestion.
pub async fn ingest(app: &App, file: PathBuf, name: String, source: String) -> Result<Asset> {
    let cleanup = file.clone();
    let result = insert(app, file, name, source, None).await;
    if result.is_err() { let _ = tokio::fs::remove_file(cleanup).await; }
    result
}

pub(super) async fn ingest_cancelable(app: &App, file: PathBuf, name: String, source: String, cancel: &tokio_util::sync::CancellationToken) -> Result<Asset> {
    let cleanup = file.clone();
    let result = insert(app, file, name, source, Some(cancel)).await;
    if result.is_err() { let _ = tokio::fs::remove_file(cleanup).await; }
    result
}

pub async fn ingest_generated(app: &App, file: PathBuf, name: String, source: String) -> Result<Asset> {
    if matches!(source.as_str(), "import" | "export") {
        let _ = tokio::fs::remove_file(file).await;
        return Err(Error::bad("生成素材来源无效"));
    }
    ingest(app, file, name, source).await
}

pub(super) async fn upload(State(app): State<App>, mut multipart: Multipart) -> Result<Json<Asset>> {
    let temp = tempfile::Builder::new().prefix("asset-upload-").tempdir_in(app.dir.as_path())?;
    let path = temp.path().join("upload.part");
    let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&path).await?;
    let mut name = None;
    let mut bytes = 0u64;
    while let Some(mut field) = multipart.next_field().await.map_err(|_| Error::bad("上传表单格式无效"))? {
        if name.is_some() || field.name() != Some("file") { return Err(Error::bad("仅支持一个名为 file 的文件字段")); }
        name = field.file_name().map(str::to_owned);
        if name.is_none() { return Err(Error::bad("缺少上传文件名")); }
        while let Some(chunk) = field.chunk().await.map_err(|_| Error::bad("读取上传文件失败"))? {
            bytes = bytes.checked_add(chunk.len() as u64).ok_or_else(|| Error::bad("文件过大"))?;
            if bytes == 0 || bytes > MAX_BYTES { return Err(Error::bad("文件大小须为 1 字节至 20 GiB")); }
            file.write_all(&chunk).await?;
        }
    }
    file.flush().await?;
    drop(file);
    if bytes == 0 { return Err(Error::bad("文件大小须为 1 字节至 20 GiB")); }
    let name = name.ok_or_else(|| Error::bad("缺少上传文件"))?;
    Ok(Json(ingest(&app, path, name, "import".into()).await?))
}
