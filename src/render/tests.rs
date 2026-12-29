use super::*;
use std::fs;

fn options() -> Value {
    json!({"width":160,"height":96,"fps":10,"codec":"h264","crf":18,"hardware":false})
}

#[test]
fn bounds_frame_grid_and_software_fallback() {
    let mut value = options();
    assert_eq!(Options::parse(value.clone()).unwrap().encoders(), ["libx264"]);
    value["hardware"] = json!(true);
    value["codec"] = json!("hevc");
    let encoders = Options::parse(value.clone()).unwrap().encoders();
    assert!(encoders.len() >= 2);
    assert_eq!(encoders.last().unwrap(), "libx265");
    for (key, invalid) in [("width", json!(161)), ("height", json!(8192)), ("fps", json!(0)),
                           ("crf", json!(52)), ("codec", json!("h264 -i other"))] {
        let mut bad = value.clone();
        bad[key] = invalid;
        assert!(Options::parse(bad).is_err());
    }
    assert_eq!(graph::frame(0, 30), 0);
    assert_eq!(graph::frame(333, 30), 10);
    assert_eq!(graph::frame(334, 30), 11);
    assert_eq!(graph::frame(1_000, 30), 30);
}

const CAPTION: &str = "字: '100%' %{pts} ;[x]\\";

fn project() -> Project {
    let track = |kind, start, duration, speed, mute, hide| json!({
        "id":kind,"name":kind,"kind":kind,"locked":false,"muted":mute,"hidden":hide,
        "clips":[{
            "id":kind,"assetId":if kind == "subtitle" { None } else { Some(kind) },
            "text":if kind == "subtitle" { Some(CAPTION) } else { None },
            "startMs":start,"durationMs":duration,"inMs":0,"speed":speed,
            "volume":1,"opacity":1,"scale":1,"x":0,"y":0,"rotation":0,
            "fadeInMs":0,"fadeOutMs":0,"brightness":0,"contrast":0,"saturation":0,"temperature":0
        }]
    });
    serde_json::from_value(json!({
        "id":"p","name":"导出测试","revision":1,"width":160,"height":96,"fps":10,
        "tracks":[track("subtitle",0,1000,1.0,false,false),track("image",401,399,1.0,false,false),
                  track("video",200,800,2.0,false,false)]
    })).unwrap()
}

fn plan(dir: &Path, p: &Project) -> graph::Plan {
    graph::build(dir, p, &Options::parse(options()).unwrap(), |kind| {
        let video = kind == "video";
        let asset = serde_json::from_value(json!({
            "id":kind,"name":kind,"kind":kind,"source":"import","tags":[],"createdAt":1,
            "width":160,"height":96,"durationMs":2000,"size":1234,"codec":"test",
            "hasAudio":video,"thumb":false,"proxy":false,"waveform":[]
        }))?;
        Ok((asset, dir.join(kind)))
    }).unwrap()
}

#[test]
fn hidden_and_muted_are_independent_and_text_is_literal() {
    let work = tempfile::tempdir().unwrap();
    let dir = work.path();
    let mut p = project();
    p.tracks[2].hidden = true;
    assert_eq!(plan(dir, &p).duration_ms, 1000);
    let filters = || fs::read_to_string(dir.join("timeline.ffscript")).unwrap();
    let script = filters();
    assert!(script.contains("[0:a:0]") && !script.contains("[0:v:0]"));
    assert!(script.contains("atrim=end_sample=9600,") && script.contains("atempo="));
    assert!(script.contains("[lead0][clip0]concat=n=2:v=0:a=1"));
    assert!(script.contains("gte(n,5)*lt(n,8)"));
    assert!(!script.contains(CAPTION) && script.contains("expansion=none"));
    assert_eq!(fs::read_to_string(dir.join("caption1.txt")).unwrap(), CAPTION);
    p.tracks[2].hidden = false;
    p.tracks[2].muted = true;
    plan(dir, &p);
    assert!(filters().contains("[0:v:0]") && !filters().contains("[0:a:0]"));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn real_export_checks_pixels_and_sound() {
    use std::time::Duration;
    let work = tempfile::tempdir().unwrap();
    let dir = work.path();
    async fn ffmpeg(dir: &Path, args: &[&str]) -> Vec<u8> {
        let output = Command::new("ffmpeg").current_dir(dir).args(["-loglevel", "error", "-nostdin"])
            .args(args).output().await.unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        output.stdout
    }
    // Source files have no extension, as in the content-addressed store.
    ffmpeg(dir, &["-f", "lavfi", "-i", "color=red:s=160x96:r=20:d=2", "-f", "lavfi", "-i",
        "sine=frequency=440:duration=2", "-c:v", "libx264", "-c:a", "aac", "-f", "mp4", "video"]).await;
    let mut ppm = b"P6\n160 96\n255\n".to_vec();
    ppm.extend([0, 0, 255].repeat(160 * 96));
    fs::write(dir.join("image"), ppm).unwrap();
    let mut p = project();
    let image = &mut p.tracks[1].clips[0];
    image.scale = 0.75;
    image.rotation = 10.0;
    image.brightness = 5.0;
    image.opacity = 0.95;
    let video = &mut p.tracks[2].clips[0];
    video.in_ms = 200;
    video.fade_in_ms = 100;
    video.fade_out_ms = 100;
    let plan = plan(dir, &p);
    let options = Options::parse(options()).unwrap();
    let render = |flag| command(Path::new("ffmpeg"), dir, &plan, &options, "libx264", flag).unwrap();
    let mut out = tokio::time::timeout(Duration::from_secs(30), render("-/filter_complex").output()).await.unwrap().unwrap();
    if String::from_utf8_lossy(&out.stderr).contains("Unrecognized option '/filter_complex'") {
        out = tokio::time::timeout(Duration::from_secs(30), render("-filter_complex_script").output()).await.unwrap().unwrap();
    }
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("progress=end"));
    let frames = ffmpeg(dir, &["-i", "movie.mp4", "-an", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]).await;
    assert_eq!(frames.len(), 10 * 160 * 96 * 3);
    let center = |n: usize| {
        let i = (n * 160 * 96 + 48 * 160 + 80) * 3;
        &frames[i..i + 3]
    };
    assert!(center(1).iter().all(|v| *v < 20));
    assert!(center(4)[0] > 200 && center(5)[2] > 200 && center(7)[2] > 200 && center(8)[0] > 200);
    let audio = ffmpeg(dir, &["-i", "movie.mp4", "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]).await;
    let peak = |samples: &[u8]| samples.chunks_exact(2).map(|s| i16::from_le_bytes([s[0],s[1]]).unsigned_abs()).max().unwrap();
    assert!(peak(&audio[..9600]) < 30 && peak(&audio[38400..57600]) > 500);
}
