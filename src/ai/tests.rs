use super::*;
use axum::{routing::get, Json, Router};
use serde_json::json;

async fn mock(routes: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    base
}

#[tokio::test]
async fn model_discovery_respects_metadata_and_masks_upstream_errors() {
    let base = mock(Router::new()
        .route("/v1/models", get(|| async { Json(json!({"data":[
            {"id":"video-foo"}, {"id":"abc","capabilities":["image","unsupported"]}
        ]})) }))
        .route("/v1/bad/models", get(|| async { (StatusCode::UNAUTHORIZED,"sensitive body") }))).await;
    let mut p = Provider { base_url: base, key: String::new(), models: vec![] };
    let client = reqwest::Client::new();
    let models = p.discover(&client).await.unwrap();
    assert!(models[0].capabilities.is_empty());
    assert_eq!(models[1].capabilities, ["image"]);
    p.base_url.push_str("/bad");
    let err = p.discover(&client).await.err().unwrap().to_string();
    assert!(err.contains("401") && !err.contains("sensitive body"));
}

#[tokio::test]
async fn image_request_uses_dimensions_and_does_not_expose_quota_response() {
    let base = mock(Router::new().route("/v1/images/generations", axum::routing::post(
        |headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
            assert_eq!(headers["authorization"], "Bearer test-token");
            assert_eq!(body, json!({"model":"test", "prompt":"moon", "size":"800x600", "n":1}));
            (StatusCode::TOO_MANY_REQUESTS, Json(json!({"error":{"code":"insufficient_quota","message":"test-token"}})))
        }))).await;
    let p = Provider { base_url:base, key:"test-token".into(), models:vec![] };
    let error = p.image(&Client::new(), "test", "moon", "800x600").await.unwrap_err().to_string();
    assert!(error.contains("额度不足") && !error.contains("test-token"));
}

#[tokio::test]
async fn resumed_video_queries_saved_id_without_resubmitting() {
    let base = mock(Router::new().route("/v1/videos/existing",get(|| async {
        Json(json!({"status":"completed"}))
    })).route("/v1/videos/existing/content",get(|| async {StatusCode::GONE}))).await;
    let dir = tempfile::tempdir().unwrap();
    let app = App::open(dir.path().into(), Default::default(), "test".into()).unwrap();
    let Json(channel) = save(State(app.clone()), axum::body::Bytes::from(json!({
        "name":"mock", "baseUrl":base, "models":[{"id":"movie","capabilities":["video"]}]
    }).to_string())).await.unwrap();
    let params = json!({"model":"movie","providerId":channel.id,"prompt":"sunrise"});
    let job = crate::jobs::submit(&app, "video", params.clone(), "recover-video").await.unwrap();
    app.db().unwrap().execute("UPDATE jobs SET status='running',upstream='existing' WHERE id=?1", [&job.id]).unwrap();
    let ctx = crate::JobContext{app,id:job.id,cancel:Default::default()};
    let error = run(ctx, "video", params).await.unwrap_err();
    assert!(error.to_string().contains("410"), "{error}");
}
