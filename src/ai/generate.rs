use super::{json_response, network, provider, send, Client, Duration, Error, Provider, Result, Url, Value};
use crate::{assets, App, JobContext};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{multipart::{Form, Part}, RequestBuilder};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::json;
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, time::{sleep, timeout}};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Params {
    provider_id: String, model: String, prompt: String,
    width: Option<i64>, height: Option<i64>, count: Option<i64>, seconds: Option<i64>,
    first_asset_id: Option<String>, last_asset_id: Option<String>, source: Option<String>,
}

impl Params {
    fn source(&self) -> &str { self.source.as_deref().unwrap_or("generate") }
    fn capability(&self, kind: &str) -> Result<&'static str> {
        if self.prompt.trim().is_empty() || self.prompt.encode_utf16().count() > 16000 {
            return Err(Error::bad("提示词需 1–16000 个字符"));
        }
        if !matches!(self.source(), "generate" | "chat" | "skill") { return Err(Error::bad("生成来源无效")); }
        match (kind, self.first_asset_id.is_some(), self.last_asset_id.is_some()) {
            ("image", false, false) if self.seconds.is_none() && (1..=4).contains(&self.count.unwrap_or(1)) => Ok("image"),
            ("video", first, last) if self.count.unwrap_or(1) == 1 && (1..=60).contains(&self.seconds.unwrap_or(4)) => {
                if last && !first { return Err(Error::bad("请先指定首帧")); }
                Ok(if last { "keyframes" } else if first { "imageToVideo" } else { "video" })
            }
            _ => Err(Error::bad("图片支持 1–4 张，视频支持 1–60 秒，参考帧仅用于视频")),
        }
    }
}

pub async fn run(ctx: JobContext, kind: &str, params: Value) -> Result<Value> {
    let args: Params = serde_json::from_value(params).map_err(|_| Error::bad("请填写渠道、模型、提示词和正确的生成参数"))?;
    let cap = args.capability(kind)?;
    let video = kind == "video";
    let w = args.width.unwrap_or(if video { 1280 } else { 1024 });
    let h = args.height.unwrap_or(if video { 720 } else { 1024 });
    if !(1..=8192).contains(&w) || !(1..=8192).contains(&h) { return Err(Error::bad("宽高须为 1–8192 的整数")); }
    let size = format!("{w}x{h}");
    if video && ctx.upstream()?.is_some() {
        if let Some(saved) = ctx.previous()? {
            if let Some(uid) = saved["assetIds"][0].as_str() {
                if assets::get(&ctx.app, uid).is_ok() { return Ok(saved); }
            }
        }
        // Recover the crash window between the asset commit and partial checkpoint.
        let name = format!("视频-{}.mp4", ctx.id);
        let found: Option<String> = ctx.app.db()?.query_row(
            "SELECT id FROM assets WHERE json_extract(data,'$.name')=?1 AND json_extract(data,'$.source')=?2 AND json_extract(data,'$.kind')='video' LIMIT 1",
            [name.as_str(), args.source()], |r| r.get(0)).optional()?;
        if let Some(uid) = found { return Ok(json!({"assetIds":[uid]})); }
    }
    let p = provider(&ctx.app, &args.provider_id, &args.model, cap)?;
    if video {
        let output = timeout(Duration::from_secs(3600), p.video(&ctx, &args, &size)).await
            .map_err(|_| Error::upstream("视频轮询超过 60 分钟，上游可能仍在处理"))??;
        let asset = ingest(&ctx, args.source(), 0, Output::Video(output)).await?;
        let result = json!({"assetIds":[asset]});
        ctx.partial(result.clone())?;
        return Ok(result);
    }
    let count = args.count.unwrap_or(1);
    let mut ids = vec![];
    let mut failures = vec![];
    for index in 0..count {
        if ctx.cancel.is_cancelled() { return Err(Error::conflict("任务已取消")); }
        let item = match p.image(&ctx.app.client, &args.model, &args.prompt, &size).await {
            Ok(data) => ingest(&ctx, args.source(), index, Output::Image(data)).await,
            Err(err) => Err(err),
        };
        match item {
            Ok(uid) => ids.push(uid),
            Err(err) => failures.push(json!({"index":index+1,"error":err.to_string()})),
        }
        ctx.partial(json!({"assetIds":ids,"failures":failures}))?;
        if index+1 < count { ctx.progress((index+1) as f64 * 100. / count as f64)?; }
    }
    if !failures.is_empty() {
        return Err(Error::upstream(format!("已入库 {}/{count} 张。{}", ids.len(), failures[0]["error"].as_str().unwrap_or("图片生成失败"))));
    }
    Ok(json!({"assetIds":ids}))
}

impl Provider {
    pub(super) async fn image(&self, client: &Client, model: &str, prompt: &str, size: &str) -> Result<Value> {
        let req = client.post(format!("{}/images/generations", self.base_url)).timeout(Duration::from_secs(600))
            .json(&json!({"model":model,"prompt":prompt,"size":size,"n":1}));
        let mut result = json_response(self.auth(req), 48 << 20).await?;
        result.get_mut("data").and_then(|d| d.get_mut(0)).map(Value::take)
            .ok_or_else(|| Error::upstream("图片协议不兼容，缺少 data[0]"))
    }

    async fn video(&self, ctx: &JobContext, args: &Params, size: &str) -> Result<RequestBuilder> {
        let client = &ctx.app.client;
        let endpoint = format!("{}/videos", self.base_url);
        let task = if let Some(task) = ctx.upstream()? { task } else {
            let mut form = Form::new().text("model", args.model.clone()).text("prompt", args.prompt.clone())
                .text("size", size.to_owned()).text("seconds", args.seconds.unwrap_or(4).to_string());
            for (field, uid) in [("input_reference", &args.first_asset_id), ("last_frame", &args.last_asset_id)] {
                if let Some(uid) = uid { form = form.part(field, reference(&ctx.app, uid).await?); }
            }
            let request = client.post(&endpoint).multipart(form).timeout(Duration::from_secs(120));
            let body = json_response(self.auth(request), 1 << 20).await?;
            let task = body["id"].as_str().or_else(|| body["task_id"].as_str())
                .filter(|s| valid_id(s) && (self.key.is_empty() || !s.contains(&self.key)))
                .ok_or_else(|| Error::upstream("视频协议不兼容，未取得有效任务 ID"))?;
            ctx.set_upstream(task)?;
            task.to_owned()
        };
        if !valid_id(&task) { return Err(Error::bad("视频任务 ID 无效")); }
        let status_url = format!("{endpoint}/{task}");
        let mut delay = 2;
        let mut errors = 0;
        loop {
            if ctx.cancel.is_cancelled() { return Err(Error::conflict("已停止本地轮询，上游可能仍在生成")); }
            let request = client.get(&status_url).timeout(Duration::from_secs(45));
            let data = match json_response(self.auth(request), 1 << 20).await {
                Ok(data) => { errors = 0; data }
                Err(e) if errors < 3 && retryable(&e) => { errors += 1; Value::Null }
                Err(e) => return Err(e),
            };
            if errors == 0 {
                match data["status"].as_str().unwrap_or("").to_ascii_lowercase().as_str() {
                    "completed" | "succeeded" | "success" => {
                        let direct = data["url"].as_str().or_else(|| data["video_url"].as_str())
                            .or_else(|| data["data"]["url"].as_str()).or_else(|| data["output"][0]["url"].as_str());
                        return match direct {
                            Some(url) => download(client, url),
                            None => Ok(self.auth(client.get(format!("{status_url}/content")))),
                        };
                    }
                    "failed" | "error" | "cancelled" | "canceled" | "expired" => return Err(Error::upstream("渠道报告视频失败、取消或过期")),
                    "queued" | "pending" | "running" | "processing" | "in_progress" | "submitted" => {
                        if let Some(progress) = data["progress"].as_f64() { ctx.progress(progress.clamp(0., 99.))?; }
                    }
                    _ => return Err(Error::upstream("视频协议不兼容，无法识别任务状态")),
                }
            }
            sleep(Duration::from_secs(delay)).await;
            delay = (delay * 2).min(15);
        }
    }
}

fn valid_id(id: &str) -> bool {
    !matches!(id, "" | "." | "..") && id.len() <= 512 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}
fn retryable(e: &Error) -> bool {
    ["网络请求失败", "上游请求超时", "HTTP 429", "HTTP 5", "HTTP 408"].iter().any(|s| e.message.starts_with(*s))
}

async fn reference(app: &App, uid: &str) -> Result<Part> {
    let asset = assets::get(app, uid)?;
    if asset.kind != "image" || asset.size > 20 << 20 { return Err(Error::bad("参考帧须为 20 MiB 以内的图片")); }
    let format = match asset.codec.as_str() {
        "mjpeg" | "jpeg" => "jpeg", "png" => "png", "webp" => "webp",
        _ => return Err(Error::bad("参考帧仅支持 PNG、JPEG、WebP")),
    };
    let bytes = tokio::fs::read(assets::path(app, uid)?).await?;
    Part::bytes(bytes).file_name(format!("frame.{format}")).mime_str(&format!("image/{format}")).map_err(network)
}

// Return URLs are independent of the provider endpoint. Never forward its key.
fn download(client: &Client, raw: &str) -> Result<RequestBuilder> {
    let invalid = || Error::upstream("上游返回的素材地址无效");
    let url = Url::parse(raw).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty()
        || url[url::Position::BeforeUsername..url::Position::BeforeHost].contains('@') {
        return Err(invalid());
    }
    Ok(client.get(url))
}

enum Output { Image(Value), Video(RequestBuilder) }
async fn ingest(ctx: &JobContext, source: &str, index: i64, output: Output) -> Result<String> {
    let temp = tempfile::Builder::new().prefix("generated-").tempdir_in(ctx.app.dir.as_path())?;
    let path = temp.path().join("media.part");
    let mut file = tokio::fs::File::create(&path).await?;
    let video = matches!(&output, Output::Video(_));
    let request = match output {
        Output::Video(req) => Some(req),
        Output::Image(data) => {
            if let Some(encoded) = data["b64_json"].as_str() {
                for block in encoded.as_bytes().chunks(256 * 1024) {
                    file.write_all(&STANDARD.decode(block).map_err(|_| Error::upstream("图片 Base64 无效"))?).await?;
                }
                None
            } else {
                Some(download(&ctx.app.client, data["url"].as_str().ok_or_else(|| Error::upstream("图片缺少 url 或 b64_json"))?)?)
            }
        }
    };
    if let Some(req) = request {
        let mut response = send(req.timeout(Duration::from_secs(900))).await?;
        let mut remaining: u64 = if video { 20 << 30 } else { 64 << 20 };
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            remaining = remaining.checked_sub(chunk.len() as u64).ok_or_else(|| Error::upstream("下载素材超过大小限制"))?;
            file.write_all(&chunk).await?;
        }
    }
    file.flush().await?;
    drop(file);
    let mut header = [0u8; 12];
    tokio::fs::File::open(&path).await?.read_exact(&mut header).await.map_err(|_| Error::upstream("素材为空或下载不完整"))?;
    let name = if video {
        if &header[4..8] != b"ftyp" { return Err(Error::upstream("视频协议要求 MP4 文件")); }
        format!("视频-{}.mp4", ctx.id)
    } else {
        let ext = if header.starts_with(b"\x89PNG\r\n\x1a\n") { "png" }
            else if header.starts_with(&[0xff, 0xd8, 0xff]) { "jpg" }
            else if header.starts_with(b"RIFF") && &header[8..] == b"WEBP" { "webp" }
            else { return Err(Error::upstream("生成结果须为 PNG、JPEG 或 WebP 图片")); };
        format!("图片-{}-{}.{ext}", ctx.id, index+1)
    };
    let asset = assets::ingest_generated(&ctx.app, path, name, source.to_owned()).await?;
    if asset.kind != if video { "video" } else { "image" } { return Err(Error::upstream("返回媒体类型不符")); }
    Ok(asset.id)
}
