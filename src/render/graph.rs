use super::Options;
use crate::{Asset, Clip, Error, Project, Result};
use std::{ffi::OsString, fs, path::{Path, PathBuf}};

pub(super) struct Plan {
    pub inputs: Vec<OsString>,
    pub duration_ms: i64,
}

pub(super) fn seconds(ms: i64) -> String {
    format!("{:.3}", ms as f64 / 1000.0)
}

pub(super) fn frame(ms: i64, fps: i64) -> i64 {
    // Both edges use ceil so frame N belongs to exactly one half-open interval.
    (ms * fps + 999) / 1000
}

fn subtitle(c: &Clip, dir: &Path, layer: usize, h: i64, ratio: f64) -> Result<String> {
    let text = c.text.as_deref().unwrap_or_default();
    if text.trim().is_empty() || text.contains('\0') {
        return Err(Error::bad("字幕不能为空或包含 NUL 字符"));
    }
    if [c.rotation, c.brightness, c.contrast, c.saturation, c.temperature].iter().any(|n| *n != 0.0) {
        return Err(Error::bad("字幕暂不支持旋转或调色，请先重置这些属性"));
    }
    let filename = format!("caption{layer}.txt");
    fs::write(dir.join(&filename), text.replace("\r\n", "\n"))?;
    let font = [
        "C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simhei.ttf",
        "/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ].into_iter().find(|f| Path::new(f).is_file())
        .map(|path| format!("fontfile='{}':", path.replace(':', "\\:"))).unwrap_or_default();
    let size = (h as f64 * 0.06 * c.scale).round().max(1.0);
    let border = (size / 18.0).round().max(1.0);
    let x = (c.x * ratio).round();
    let y = (c.y * ratio).round();
    let mut alpha = c.opacity.to_string();
    if c.fade_in_ms > 0 {
        alpha.push_str(&format!("*clip((t-{})/{},0,1)", seconds(c.start_ms), seconds(c.fade_in_ms)));
    }
    if c.fade_out_ms > 0 {
        alpha.push_str(&format!("*clip(({}-t)/{},0,1)", seconds(c.start_ms + c.duration_ms), seconds(c.fade_out_ms)));
    }
    // Fixed relative filenames and expansion=none keep user text out of both parsers.
    Ok(format!("drawtext={font}textfile={filename}:expansion=none:fontsize={size}:fontcolor=white:borderw={border}:bordercolor=black:x=(w-text_w)/2+({x}):y=h*0.90-text_h+({y}):alpha='{alpha}'"))
}

fn sound(c: &Clip, input: usize) -> String {
    let samples = c.duration_ms * 48;
    let mut audio = format!("[{input}:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB");
    // Each stage stays in atempo's overlap-add range, including 0.25x and 4x.
    if c.speed != 1.0 {
        let s = c.speed.sqrt();
        audio.push_str(&format!(",atempo={s},atempo={s}"));
    }
    audio.push_str(&format!(",apad=whole_len={samples},atrim=end_sample={samples},volume={}", c.volume));
    if c.fade_in_ms > 0 {
        audio.push_str(&format!(",afade=t=in:ss=0:ns={}", c.fade_in_ms * 48));
    }
    if c.fade_out_ms > 0 {
        let len = c.fade_out_ms * 48;
        audio.push_str(&format!(",afade=t=out:ss={}:ns={len}", samples - len));
    }
    if c.start_ms == 0 {
        return format!("{audio}[a{input}]");
    }
    // Generate leading silence on demand. An adelay ring buffer can otherwise
    // allocate several GiB for a short clip near the end of a long project.
    let lead = c.start_ms * 48;
    format!("{audio}[clip{input}];anullsrc=r=48000:cl=stereo,atrim=end_sample={lead},aformat=sample_fmts=fltp[lead{input}];[lead{input}][clip{input}]concat=n=2:v=0:a=1[a{input}]")
}

// These four controls form an affine RGB transform. A two-point cube interpolates it
// without clipping intermediate values between contrast, saturation and the offsets.
fn grade(dir: &Path, input: usize, c: &Clip) -> Result<String> {
    if [c.brightness, c.contrast, c.saturation, c.temperature].iter().all(|n| *n == 0.0) {
        return Ok(String::new());
    }
    let mut data = String::from("LUT_3D_SIZE 2\n");
    for i in 0..8 {
        let [r, g, b] = [i & 1, (i >> 1) & 1, i >> 2].map(|v| {
            (v as f64 - 0.5) * (1.0 + c.contrast / 100.0) + 0.5
        });
        let luma = r * 0.2126 + g * 0.7152 + b * 0.0722;
        let [r, g, b] = [r, g, b].map(|v| luma + (v - luma) * (1.0 + c.saturation / 100.0) + c.brightness / 255.0);
        let t = c.temperature / 500.0;
        data.push_str(&format!("{:.8} {g:.8} {:.8}\n", r + t, b - t));
    }
    let filename = format!("grade{input}.cube");
    fs::write(dir.join(&filename), data)?;
    Ok(format!(",lut3d=file={filename}:interp=trilinear"))
}

fn picture(dir: &Path, input: usize, c: &Clip, a: &Asset, w: i64, h: i64, fps: i64) -> Result<String> {
    if a.width < 1 || a.height < 1 {
        return Err(Error::bad("素材缺少有效的画面尺寸"));
    }
    let fit = (w as f64 / a.width as f64).min(h as f64 / a.height as f64) * c.scale;
    let width = (a.width as f64 * fit).round().max(1.0);
    let height = (a.height as f64 * fit).round().max(1.0);
    let angle = c.rotation.to_radians();
    let (sin, cos) = angle.sin_cos();
    let rw = (width * cos.abs() + height * sin.abs() - 1e-8).ceil();
    let rh = (height * cos.abs() + width * sin.abs() - 1e-8).ceil();
    if rw * rh > 16_777_216.0 {
        return Err(Error::bad("单层旋转缩放后超过 16777216 像素，请降低导出尺寸或缩放"));
    }
    let first = frame(c.start_ms, fps);
    let count = frame(c.start_ms + c.duration_ms, fps) - first;
    let mut video = format!("[{input}:v:0]");
    if a.kind == "image" {
        video.push_str("trim=end_frame=1,");
    } else {
        let phase = first as f64 / fps as f64 - c.start_ms as f64 / 1000.0;
        video.push_str(&format!("settb=AVTB,setpts=(PTS-STARTPTS)/{}-{phase:.9}/TB,fps=fps={fps}:start_time=0:round=up,", c.speed));
    }
    video.push_str(&format!("scale={width}:{height}:flags=bicubic,setsar=1,format=rgba"));
    video.push_str(&grade(dir, input, c)?);
    if angle != 0.0 {
        video.push_str(&format!(",rotate={angle:.12}:ow={rw}:oh={rh}:c=none"));
    }
    if c.opacity != 1.0 {
        video.push_str(&format!(",colorchannelmixer=aa={}", c.opacity));
    }
    // Clone only after transforming a still. Repeat the last video frame for rounding
    // at the source boundary. The overlay itself is gated by the timeline interval.
    video.push_str(&format!(",tpad=stop_mode=clone:stop=-1,trim=end_frame={count},settb=1/{fps},setpts=N+{first}"));
    if c.fade_in_ms > 0 {
        video.push_str(&format!(",fade=t=in:alpha=1:st={}:d={}", seconds(c.start_ms), seconds(c.fade_in_ms)));
    }
    if c.fade_out_ms > 0 {
        let start = c.start_ms + c.duration_ms - c.fade_out_ms;
        video.push_str(&format!(",fade=t=out:alpha=1:st={}:d={}", seconds(start), seconds(c.fade_out_ms)));
    }
    video.push_str(&format!("[p{input}]"));
    Ok(video)
}

pub(super) fn build(
    dir: &Path,
    p: &Project,
    o: &Options,
    mut resolve: impl FnMut(&str) -> Result<(Asset, PathBuf)>,
) -> Result<Plan> {
    let mut duration_ms = 0;
    for clip in p.tracks.iter().flat_map(|t| &t.clips) {
        let end = clip.start_ms.saturating_add(clip.duration_ms);
        if clip.start_ms < 0 || clip.duration_ms <= 0 || end > 21_600_000
            || clip.in_ms < 0 || !(0.25..=4.0).contains(&clip.speed)
            || !(0..=clip.duration_ms).contains(&clip.fade_in_ms)
            || !(0..=clip.duration_ms).contains(&clip.fade_out_ms)
        {
            return Err(Error::bad("片段时间、速度或淡入淡出设置无效"));
        }
        duration_ms = duration_ms.max(end);
    }
    if duration_ms == 0 || p.width <= 0 || p.height <= 0 {
        return Err(Error::bad("请检查画布尺寸，并先在时间线上添加片段"));
    }
    let ratio = (o.width as f64 / p.width as f64).min(o.height as f64 / p.height as f64);
    let w = (p.width as f64 * ratio).round().max(1.0) as i64;
    let h = (p.height as f64 * ratio).round().max(1.0) as i64;
    let fps = o.fps;
    let mut graph = vec![
        format!("color=c=black:s={w}x{h}:r={fps}:d={},format=rgb24[v0]", seconds(duration_ms)),
        format!("anullsrc=r=48000:cl=stereo,atrim=end_sample={},aformat=sample_fmts=fltp[silence]", duration_ms * 48),
    ];
    let mut audio = String::from("[silence]");
    let mut mix = 1;
    let mut layer = 0;
    let mut inputs: Vec<OsString> = Vec::new();
    let mut input = 0;
    for track in p.tracks.iter().rev() {
        for c in &track.clips {
            let first = frame(c.start_ms, fps);
            let last = frame(c.start_ms + c.duration_ms, fps);
            let visible = !track.hidden && c.opacity > 0.0 && first < last && track.kind != "audio";
            let gate = format!("enable='gte(n,{first})*lt(n,{last})'");
            let next = layer + 1;
            if track.kind == "subtitle" {
                if visible {
                    let text = subtitle(c, dir, layer, h, ratio)?;
                    graph.push(format!("[v{layer}]{text}:{gate}[v{next}]"));
                    layer = next;
                }
                continue;
            }
            let id = c.asset_id.as_deref().ok_or_else(|| Error::bad("片段缺少素材引用"))?;
            let (a, path) = resolve(id)?;
            let audible = !track.muted && c.volume > 0.0 && (a.kind == "audio" || a.has_audio);
            if !visible && !audible {
                continue;
            }
            // ponytail: one graph opens all decoders concurrently. Segment long projects
            // before lifting this limit, including Windows' process command line limit.
            if input >= 48 {
                return Err(Error::bad("单次导出最多合成 48 个媒体片段，字幕不计，请分段导出"));
            }
            inputs.extend(["-threads", "1", "-protocol_whitelist", "file"].map(OsString::from));
            if a.kind != "image" {
                if c.in_ms > 0 {
                    inputs.push("-ss".into());
                    inputs.push(seconds(c.in_ms).into());
                }
                let source_len = c.duration_ms as f64 * c.speed / 1000.0;
                inputs.push("-t".into());
                inputs.push(format!("{source_len:.6}").into());
            }
            inputs.push("-i".into());
            inputs.push(std::path::absolute(path)?.into_os_string());
            if audible {
                graph.push(sound(c, input));
                audio.push_str(&format!("[a{input}]"));
                mix += 1;
            }
            if visible {
                graph.push(picture(dir, input, c, &a, w, h, fps)?);
                let x = (c.x * ratio).round();
                let y = (c.y * ratio).round();
                graph.push(format!("[v{layer}][p{input}]overlay=x=(W-w)/2+({x}):y=(H-h)/2+({y}):format=rgb:eof_action=pass:repeatlast=0:{gate}[v{next}]"));
                layer = next;
            }
            input += 1;
        }
    }
    graph.push(format!("[v{layer}]pad={}:{}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[video]", o.width, o.height));
    graph.push(format!("{audio}amix=inputs={mix}:duration=first:normalize=0[audio]"));
    fs::write(dir.join("timeline.ffscript"), graph.join(";\n"))?;
    Ok(Plan { inputs, duration_ms })
}
