use crate::{App, Asset, Error, Result};
use serde::Deserialize;
use std::{path::Path, process::Stdio};
use tokio::{io::AsyncReadExt, process::Command};
use tokio_util::sync::CancellationToken;

#[derive(Debug)]
pub(super) struct MediaInfo {
    pub mime: String,
    pub kind: String,
    pub width: i64,
    pub height: i64,
    pub duration_ms: i64,
    pub size: i64,
    pub codec: String,
    pub has_audio: bool,
    pub waveform: Vec<f64>,
}

#[derive(Deserialize)]
struct Probe {
    streams: Vec<Stream>,
    format: Option<Format>,
}
#[derive(Deserialize)]
struct Stream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<i64>,
    height: Option<i64>,
    duration: Option<String>,
}
#[derive(Deserialize)]
struct Format {
    format_name: Option<String>,
    duration: Option<String>,
    size: Option<String>,
}

fn command(binary: &Path) -> Command {
    let mut c = if binary.components().count() > 1 {
        Command::new(std::path::absolute(binary).unwrap_or_else(|_| binary.to_owned()))
    } else { Command::new(binary) };
    c.kill_on_drop(true).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)] c.creation_flags(0x08000000);
    c
}

pub(super) async fn inspect(app: &App, path: &Path, cancel: Option<&CancellationToken>) -> Result<MediaInfo> {
    let mut cmd = command(&app.ffprobe);
    cmd.args(["-v", "error", "-show_entries", "format=format_name,duration,size:stream=codec_type,codec_name,width,height,duration", "-of", "json"])
        .arg(path);
    let output = if let Some(token) = cancel {
        tokio::select! { biased; _ = token.cancelled() => return Err(Error::conflict("媒体处理已取消")), r = cmd.output() => r? }
    } else { cmd.output().await? };
    if !output.status.success() || output.stdout.len() > 1024 * 1024 {
        return Err(Error::bad("文件不是受支持的媒体，或媒体信息无法读取"));
    }
    let probe: Probe = serde_json::from_slice(&output.stdout).map_err(|_| Error::bad("媒体信息格式无效"))?;
    let video = probe.streams.iter().find(|s| s.codec_type.as_deref() == Some("video"));
    let audio = probe.streams.iter().find(|s| s.codec_type.as_deref() == Some("audio"));
    if video.is_none() && audio.is_none() { return Err(Error::bad("不支持的媒体类型")); }
    let format = probe.format.unwrap_or(Format { format_name: None, duration: None, size: None });
    let seconds = video.and_then(|s| s.duration.as_deref()).or(audio.and_then(|s| s.duration.as_deref())).or(format.duration.as_deref())
        .and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.0);
    let size = format.size.as_deref().and_then(|v| v.parse::<i64>().ok()).filter(|v| *v >= 0)
        .or_else(|| std::fs::metadata(path).ok().map(|m| m.len().min(i64::MAX as u64) as i64)).unwrap_or(0);
    let format_name = format.format_name.as_deref().unwrap_or("").to_ascii_lowercase();
    let still_image = video.is_some() && (format_name.contains("image2") || format_name.contains("png_pipe")
        || format_name.contains("jpeg_pipe") || format_name.contains("webp_pipe"));
    let kind = if still_image { "image" } else if video.is_some() { "video" } else if audio.is_some() { "audio" } else { "image" };
    let codec = video.or(audio).and_then(|s| s.codec_name.clone()).unwrap_or_else(|| "unknown".into());
    let (width, height) = video.map(|s| (s.width.unwrap_or(0), s.height.unwrap_or(0))).unwrap_or((0, 0));
    let mime = mime_for(kind, format.format_name.as_deref(), &codec);
    Ok(MediaInfo { mime, kind: kind.into(), width, height, duration_ms: (seconds * 1000.0).min(i64::MAX as f64) as i64,
        size, codec, has_audio: audio.is_some(), waveform: Vec::new() })
}

fn mime_for(kind: &str, format: Option<&str>, codec: &str) -> String {
    let f = format.unwrap_or("").to_ascii_lowercase();
    if kind == "video" {
        if f.contains("webm") { "video/webm" } else if f.contains("matroska") { "video/x-matroska" } else { "video/mp4" }
    } else if kind == "audio" {
        match codec { "mp3" => "audio/mpeg", "flac" => "audio/flac", "opus" => "audio/opus", "vorbis" => "audio/ogg", "pcm_s16le" => "audio/wav", _ if f.contains("ogg") => "audio/ogg", _ => "audio/mp4" }
    } else {
        match codec { "mjpeg" => "image/jpeg", "png" => "image/png", "webp" => "image/webp", _ => "application/octet-stream" }
    }.into()
}

async fn ffmpeg(app: &App, args: &[&str], input: &Path, output: &Path, cancel: Option<&CancellationToken>) -> Result<bool> {
    let mut cmd = command(&app.ffmpeg);
    cmd.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i"]).arg(input).args(args).arg(output).stdout(Stdio::null());
    let output = if let Some(token) = cancel {
        tokio::select! { biased; _ = token.cancelled() => return Err(Error::conflict("媒体处理已取消")), r = cmd.output() => r? }
    } else { cmd.output().await? };
    Ok(output.status.success())
}

async fn waveform(app: &App, input: &Path, duration_ms: i64, cancel: Option<&CancellationToken>) -> Result<Vec<f64>> {
    let mut cmd = command(&app.ffmpeg);
    cmd.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-i"]).arg(input)
        .args(["-vn", "-ac", "1", "-ar", "1000", "-f", "f32le", "pipe:1"]);
    let mut child = cmd.spawn()?;
    let mut stdout = child.stdout.take().ok_or_else(|| Error::internal("FFmpeg 缺少音频输出"))?;
    let mut bins = [0f64; 256];
    let mut counts = [0u64; 256];
    let mut total = 0u64;
    let mut buf = [0u8; 8192];
    loop {
        let n = if let Some(token) = cancel {
            tokio::select! { biased; _ = token.cancelled() => return Err(Error::conflict("媒体处理已取消")), r = stdout.read(&mut buf) => r? }
        } else { stdout.read(&mut buf).await? };
        if n == 0 { break; }
        for b in buf[..n - (n % 4)].chunks_exact(4) {
            let sample = f32::from_le_bytes(b.try_into().unwrap()).abs().min(1.0) as f64;
            let ix = ((total as u128 * 256 / (duration_ms.max(1) as u128)).min(255)) as usize;
            bins[ix] += sample * sample; counts[ix] += 1; total += 1;
        }
    }
    let status = if let Some(token) = cancel {
        tokio::select! { biased; _ = token.cancelled() => return Err(Error::conflict("媒体处理已取消")), r = child.wait() => r? }
    } else { child.wait().await? };
    if !status.success() { return Err(Error::bad("无法分析音频波形")); }
    Ok(bins.iter().zip(counts).map(|(sum, count)| if count == 0 { 0.0 } else { (sum / count as f64).sqrt().clamp(0., 1.) }).collect())
}

pub(super) async fn derive(app: &App, original: &Path, info: &MediaInfo, cancel: Option<&CancellationToken>) -> Result<(bool, bool, Vec<f64>)> {
    let thumb = original.with_extension("jpg");
    let thumb_args: &[&str] = if info.kind == "image" { &["-frames:v", "1", "-vf", "scale=480:480:force_original_aspect_ratio=decrease"] }
        else { &["-map", "0:v:0", "-frames:v", "1", "-vf", "scale=480:480:force_original_aspect_ratio=decrease"] };
    let has_thumb = if info.kind == "audio" { false } else { ffmpeg(app, thumb_args, original, &thumb, cancel).await? };
    let proxy = original.with_extension("mp4");
    let has_proxy = if info.kind == "video" {
        ffmpeg(app, &["-map", "0:v:0", "-map", "0:a?", "-vf", "scale=480:480:force_original_aspect_ratio=decrease", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"], original, &proxy, cancel).await?
    } else { false };
    let wave = if info.has_audio { waveform(app, original, info.duration_ms, cancel).await? } else { Vec::new() };
    Ok((has_thumb, has_proxy, wave))
}

pub(super) async fn transform(app: &App, input: &Path, output: &Path, args: &[String], cancel: &CancellationToken) -> Result<()> {
    let mut cmd = command(&app.ffmpeg);
    cmd.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i"]).arg(input)
        .args(args).arg(output).stdout(Stdio::null());
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(Error::conflict("媒体处理已取消")),
        result = cmd.output() => result?,
    };
    if !result.status.success() { return Err(Error::bad("媒体转码失败，请检查输入与目标格式")); }
    Ok(())
}

pub(super) fn asset(id: String, name: String, source: String, info: MediaInfo, thumb: bool, proxy: bool) -> Asset {
    Asset { id, name, kind: info.kind, source, tags: Vec::new(), created_at: crate::now(), width: info.width, height: info.height,
        duration_ms: info.duration_ms, size: info.size, codec: info.codec, has_audio: info.has_audio, thumb, proxy, waveform: info.waveform }
}
