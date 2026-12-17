use super::{ingest, media};
use crate::{assets, Error, JobContext, Result};
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProcessSpec {
    pub asset_id: String,
    pub format: String,
    #[serde(default)]
    pub width: Option<i64>,
    #[serde(default)]
    pub height: Option<i64>,
    #[serde(default)]
    pub start_ms: Option<i64>,
    #[serde(default)]
    pub end_ms: Option<i64>,
    #[serde(default = "default_quality")]
    pub quality: i64,
}

const fn default_quality() -> i64 { 28 }

pub fn validate_process(value: Value) -> Result<ProcessSpec> {
    let spec: ProcessSpec = serde_json::from_value(value).map_err(|_| Error::bad("媒体处理参数格式无效"))?;
    if spec.asset_id.is_empty() || spec.asset_id.len() > 128
        || !matches!(spec.format.as_str(), "mp4" | "webm" | "mp3" | "wav" | "jpg" | "png")
        || !(0..=51).contains(&spec.quality)
        || spec.width.is_some() != spec.height.is_some()
        || spec.width.is_some_and(|w| !(64..=4096).contains(&w))
        || spec.height.is_some_and(|h| !(64..=4096).contains(&h))
        || spec.start_ms.is_some() != spec.end_ms.is_some()
        || spec.start_ms.is_some_and(|n| n < 0)
        || spec.end_ms.is_some_and(|n| n <= spec.start_ms.unwrap_or(0))
    {
        return Err(Error::bad("目标格式、质量、尺寸或时间范围无效"));
    }
    Ok(spec)
}

fn args(spec: &ProcessSpec, kind: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(start) = spec.start_ms { out.extend(["-ss".into(), format!("{:.3}", start as f64 / 1000.)]); }
    if let (Some(start), Some(end)) = (spec.start_ms, spec.end_ms) {
        out.extend(["-t".into(), format!("{:.3}", (end - start) as f64 / 1000.)]);
    }
    match spec.format.as_str() {
        "mp4" => out.extend(["-map".into(), "0:v:0".into(), "-map".into(), "0:a?".into(), "-c:v".into(), "libx264".into(), "-preset".into(), "veryfast".into(), "-crf".into(), spec.quality.to_string(), "-c:a".into(), "aac".into(), "-movflags".into(), "+faststart".into()]),
        "webm" => out.extend(["-map".into(), "0:v:0".into(), "-map".into(), "0:a?".into(), "-c:v".into(), "libvpx-vp9".into(), "-crf".into(), spec.quality.to_string(), "-b:v".into(), "0".into(), "-c:a".into(), "libopus".into()]),
        "mp3" => out.extend(["-vn".into(), "-c:a".into(), "libmp3lame".into(), "-q:a".into(), "4".into()]),
        "wav" => out.extend(["-vn".into(), "-c:a".into(), "pcm_s16le".into()]),
        "jpg" => out.extend(["-frames:v".into(), "1".into(), "-q:v".into(), "2".into()]),
        "png" => out.extend(["-frames:v".into(), "1".into()]),
        _ => {}
    }
    if kind != "audio" && spec.width.is_some() {
        out.extend(["-vf".into(), format!("scale={}:{}:force_original_aspect_ratio=decrease", spec.width.unwrap(), spec.height.unwrap())]);
    }
    out
}

fn output_kind(format: &str) -> &'static str {
    match format { "mp3" | "wav" => "audio", "jpg" | "png" => "image", _ => "video" }
}

fn output_name(name: &str, format: &str) -> String {
    let stem = Path::new(name).file_stem().and_then(|v| v.to_str()).unwrap_or("media");
    format!("{stem}-processed.{format}")
}

pub async fn process(ctx: JobContext, params: Value) -> Result<crate::Asset> {
    let spec = validate_process(params)?;
    if ctx.cancel.is_cancelled() { return Err(Error::conflict("媒体处理已取消")); }
    let original = assets::get(&ctx.app, &spec.asset_id)?;
    if original.kind != output_kind(&spec.format) {
        return Err(Error::bad("目标格式必须与素材类型一致"));
    }
    if spec.width.is_some() && original.kind == "audio" { return Err(Error::bad("音频不支持画面尺寸")); }
    if let (Some(start), Some(end)) = (spec.start_ms, spec.end_ms) {
        if original.duration_ms <= 0 || end > original.duration_ms { return Err(Error::bad("处理时间范围超出素材时长")); }
    }
    let _slot = tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => return Err(Error::conflict("媒体处理已取消")),
        permit = ctx.app.media_slots.clone().acquire_owned() => permit.map_err(|_| Error::internal("媒体服务已关闭"))?,
    };
    let temp = tempfile::Builder::new().prefix("asset-process-").tempdir_in(ctx.app.dir.as_path())?;
    let output = temp.path().join(format!("result.{}", spec.format));
    media::transform(&ctx.app, &assets::path(&ctx.app, &spec.asset_id)?, &output, &args(&spec, &original.kind), &ctx.cancel).await?;
    if !tokio::fs::metadata(&output).await?.is_file() || tokio::fs::metadata(&output).await?.len() == 0 {
        return Err(Error::bad("媒体处理未生成有效文件"));
    }
    drop(_slot);
    let name = output_name(&original.name, &spec.format);
    ingest::ingest_cancelable(&ctx.app, output, name, "process".into(), &ctx.cancel).await
}
