# Desktop media tools

The Tauri bundle maps this directory to `tools/` beside its packaged frontend. Stage the official FFmpeg distribution for each target platform here before producing release installers:

- Windows: `ffmpeg.exe`, `ffprobe.exe`
- macOS/Linux: `ffmpeg`, `ffprobe`

The desktop host resolves these names from the resource directory and invokes them without a shell. Do not commit third-party binaries; CI currently performs compile checks only. Docker obtains FFmpeg from the Debian package repository instead.
