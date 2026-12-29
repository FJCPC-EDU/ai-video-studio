//! One cancellable FFmpeg process at a time. Originals enter through argv only.
use crate::{assets, Error, JobContext, Project, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader},
    process::Command,
};

mod graph;
#[cfg(test)]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Options {
    width: i64,
    height: i64,
    fps: i64,
    codec: String,
    crf: i64,
    hardware: bool,
}

impl Options {
    fn parse(value: Value) -> Result<Self> {
        let o: Self = serde_json::from_value(value)
            .map_err(|_| Error::bad("请提供完整的导出尺寸、帧率、编码、质量和硬件加速设置"))?;
        if ![o.width, o.height].iter().all(|n| (64..=4096).contains(n) && n % 2 == 0)
            || !(1..=60).contains(&o.fps)
            || !(0..=51).contains(&o.crf)
            || !matches!(o.codec.as_str(), "h264" | "hevc")
        {
            return Err(Error::bad("导出要求宽高为 64–4096 偶数、帧率 1–60、CRF 0–51，编码 H.264 或 HEVC"));
        }
        Ok(o)
    }

    fn encoders(&self) -> Vec<String> {
        // Probe by actually opening the encoder: listing it does not guarantee a device.
        let mut list = Vec::new();
        if self.hardware {
            if cfg!(target_os = "macos") {
                list.push(format!("{}_videotoolbox", self.codec));
            } else {
                list.push(format!("{}_nvenc", self.codec));
                list.push(format!("{}_qsv", self.codec));
            }
        }
        list.push(if self.codec == "hevc" { "libx265" } else { "libx264" }.into());
        list
    }

    fn encode(&self, cmd: &mut Command, encoder: &str) {
        cmd.args(["-c:v", encoder]);
        let q = self.crf.to_string();
        if encoder.ends_with("_nvenc") {
            cmd.args(["-rc", "vbr", "-cq", &q, "-b:v", "0"]);
        } else if encoder.ends_with("_qsv") {
            cmd.args(["-global_quality", &q]);
        } else if encoder.ends_with("_videotoolbox") {
            cmd.arg("-q:v").arg((100 - self.crf * 99 / 51).to_string());
        } else {
            cmd.args(["-preset", "veryfast", "-crf", &q, "-threads:v", "4"]);
            if encoder == "libx265" {
                cmd.arg("-x265-params").arg(if self.crf == 0 {
                    "pools=2:frame-threads=2:lossless=1"
                } else {
                    "pools=2:frame-threads=2"
                });
            }
        }
        if self.codec == "hevc" {
            cmd.args(["-tag:v", "hvc1"]);
        }
        cmd.args(["-pix_fmt", if encoder.ends_with("_qsv") { "nv12" } else { "yuv420p" }]);
        cmd.args(["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "movie.mp4"]);
    }
}

// Keep draining both pipes even on verbose driver failures. Never buffer the full log.
async fn error_tail(mut stream: impl AsyncRead + Unpin) -> Result<String> {
    let mut bytes = Vec::new();
    let mut buf = [0; 2048];
    loop {
        let n = stream.read(&mut buf).await?;
        if n == 0 {
            return Ok(String::from_utf8_lossy(&bytes).trim().to_owned());
        }
        bytes.extend_from_slice(&buf[..n]);
        bytes.drain(..bytes.len().saturating_sub(4096));
    }
}

fn command(
    binary: &Path,
    dir: &Path,
    plan: &graph::Plan,
    options: &Options,
    encoder: &str,
    filter_option: &str,
) -> Result<Command> {
    let mut cmd = if binary.components().count() > 1 {
        Command::new(std::path::absolute(binary)?)
    } else {
        Command::new(binary)
    };
    cmd.current_dir(dir)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(["-nostdin", "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1"])
        .args(["-filter_complex_threads", "2"])
        .args(&plan.inputs)
        .args([filter_option, "timeline.ffscript", "-map", "[video]", "-map", "[audio]"])
        .arg("-t").arg(graph::seconds(plan.duration_ms));
    options.encode(&mut cmd, encoder);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    Ok(cmd)
}

async fn attempt(
    ctx: &JobContext,
    mut cmd: Command,
    duration_ms: i64,
    encoder: &str,
) -> Result<Option<String>> {
    let _permit = ctx.app.media_slots.acquire().await.map_err(|_| Error::internal("媒体服务已关闭"))?;
    let mut child = cmd.spawn().map_err(|e| Error::internal(format!("无法启动 FFmpeg：{e}")))?;
    let stdout = child.stdout.take().ok_or_else(|| Error::internal("FFmpeg 缺少进度管道"))?;
    let stderr = child.stderr.take().ok_or_else(|| Error::internal("FFmpeg 缺少错误管道"))?;
    let progress = async {
        let mut lines = BufReader::new(stdout).lines();
        while let Some(line) = lines.next_line().await? {
            if let Some(us) = line.strip_prefix("out_time_us=").and_then(|n| n.parse::<i64>().ok()) {
                ctx.progress((us as f64 / (10.0 * duration_ms as f64)).clamp(0.0, 99.0))?;
            }
        }
        Ok::<(), Error>(())
    };
    let ((), log, status) = tokio::try_join!(progress, error_tail(stderr), async {
        Ok::<_, Error>(child.wait().await?)
    })?;
    Ok((!status.success()).then(|| format!("{encoder} ({status}) {log}")))
}

pub async fn run(ctx: JobContext, project: Project, options: Value) -> Result<Value> {
    let options = Options::parse(options)?;
    let work = tempfile::Builder::new().prefix("render-").tempdir_in(ctx.app.dir.as_path())?;
    let dir = work.path();
    let plan = graph::build(dir, &project, &options, |id| {
        Ok((assets::get(&ctx.app, id)?, assets::path(&ctx.app, id)?))
    })?;
    let mut failures = Vec::new();
    // FFmpeg 9 removed -filter_complex_script. Older builds lack file-valued options.
    let mut filter_option = "-/filter_complex";
    for encoder in options.encoders() {
        let failure = loop {
            let cmd = command(&ctx.app.ffmpeg, dir, &plan, &options, &encoder, filter_option)?;
            let failure = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => return Err(Error::conflict("导出已取消")),
                result = attempt(&ctx, cmd, plan.duration_ms, &encoder) => result?,
            };
            if filter_option == "-/filter_complex" && failure.as_deref().is_some_and(|log| {
                log.contains("Unrecognized option '/filter_complex'")
            }) {
                filter_option = "-filter_complex_script";
                continue;
            }
            break failure;
        };
        if let Some(message) = failure {
            failures.push(message);
            continue;
        }
        let name: String = project.name.chars().filter(|c| {
            !c.is_control() && !"\\/:*?\"<>|".contains(*c)
        }).take(60).collect();
        let asset = assets::ingest(
            &ctx.app,
            dir.join("movie.mp4"),
            format!("{name}-导出.mp4"),
            "export".into(),
        ).await?;
        return Ok(json!({"assetIds":[asset.id], "encoder":encoder, "fallback":!failures.is_empty()}));
    }
    Err(Error::internal(format!("FFmpeg 导出失败\n{}", failures.join("\n"))))
}
