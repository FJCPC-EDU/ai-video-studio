use super::{ingest, process::validate_process};
use serde_json::json;

#[test]
fn upload_names_are_leaf_only_and_bounded() {
    assert_eq!(ingest::clean_name(r"C:\\private\\clip.mp4").unwrap(), "clip.mp4");
    assert!(ingest::clean_name("../").is_err());
    assert!(ingest::clean_name(&"x".repeat(161)).is_err());
}

#[test]
fn process_parameters_reject_invalid_ranges_and_unknown_keys() {
    let valid = json!({"assetId":"asset-1", "format":"mp4", "startMs":100, "endMs":500, "quality":24});
    assert!(validate_process(valid).is_ok());
    assert!(validate_process(json!({"assetId":"asset-1", "format":"mp4", "startMs":500, "endMs":100})).is_err());
    assert!(validate_process(json!({"assetId":"asset-1", "format":"mp4", "unexpected":true})).is_err());
    assert!(validate_process(json!({"assetId":"asset-1", "format":"mkv"})).is_err());
}
