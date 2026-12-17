use std::{env, path::PathBuf};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let token = env::var("STUDIO_TOKEN").map_err(|_| "请设置 STUDIO_TOKEN")?;
    let path = |key: &str, default: &str| PathBuf::from(env::var_os(key).unwrap_or_else(|| default.into()));
    let listener = tokio::net::TcpListener::bind(env::var("STUDIO_BIND").unwrap_or_else(|_| "127.0.0.1:8787".into())).await?;
    studio::serve(listener, path("STUDIO_DATA", "data"), path("STUDIO_WEB", "dist"), path("STUDIO_TOOLS", ""), token).await?;
    Ok(())
}
