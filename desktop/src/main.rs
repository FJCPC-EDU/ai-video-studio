use std::{path::PathBuf, thread};
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data)?;
            let tools = app.path().resolve("tools", tauri::path::BaseDirectory::Resource)
                .ok().filter(|p| p.join(format!("ffmpeg{}", std::env::consts::EXE_SUFFIX)).is_file())
                .unwrap_or_else(|| PathBuf::from(std::env::var_os("STUDIO_TOOLS").unwrap_or_default()));
            let web = app.path().resolve("web", tauri::path::BaseDirectory::Resource)
                .ok().filter(|p| p.join("index.html").is_file())
                .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist"));
            let token = uuid::Uuid::new_v4().to_string();
            let app_handle = app.handle().clone();
            thread::spawn(move || {
                let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
                runtime.block_on(async move {
                    let bind = if cfg!(debug_assertions) { "127.0.0.1:8787" } else { "127.0.0.1:0" };
                    let listener = tokio::net::TcpListener::bind(bind).await.expect("bind studio API");
                    let address = listener.local_addr().expect("studio API address");
                    let origin = if cfg!(debug_assertions) { "http://127.0.0.1:5173".to_owned() } else { format!("http://{address}") };
                    let _ = app_handle.get_webview_window("main").map(|window| window.navigate(format!("{origin}/#token={token}").parse().unwrap()));
                    let _ = studio::serve(listener, data, web, tools, token).await;
                });
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run AI Video Studio");
}
