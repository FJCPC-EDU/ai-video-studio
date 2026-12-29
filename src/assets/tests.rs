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

#[test]
fn library_filters_before_sorting_and_paging() {
    use super::{init, page, Filter};
    let db = rusqlite::Connection::open_in_memory().unwrap();
    init(&db).unwrap();
    for (id, kind, size) in [("b", "video", 3), ("a", "video", 2), ("c", "audio", 5)] {
        let data = json!({"id":id,"name":id,"kind":kind,"source":"import","tags":["风景片"],
            "createdAt":1,"size":size,"durationMs":size,"width":1,"height":1,"codec":"",
            "hasAudio":false,"thumb":false,"proxy":false,"waveform":[]});
        db.execute("INSERT INTO assets(id,hash,mime,data) VALUES(?1,?1,'',?2)",
            rusqlite::params![id, data.to_string()]).unwrap();
    }
    assert_eq!(page(&db, Filter::default()).unwrap().1, 3);
    for (sort, q, expected) in [("name", "风景", "b"), ("size", "风景片", "a"),
        ("duration", "", "a"), ("oldest", "", "a"), ("newest", "", "b")] {
        let (items, total) = page(&db, Filter { kind:"video".into(), q:q.into(), sort:sort.into(),
            offset:1, limit:Some(1), ..Default::default() }).unwrap();
        assert_eq!((total, items.len(), items[0].id.as_str()), (2, 1, expected));
    }
}
