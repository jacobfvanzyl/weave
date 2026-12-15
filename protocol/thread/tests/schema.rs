#![allow(clippy::unwrap_used)]

use std::path::Path;

use weave_thread_protocol::Frame;

#[test]
fn published_schema_matches_rust() {
    check::<Frame>("thread.schema.json");
}

#[test]
fn published_v2_schema_matches_bindings() {
    check::<weave_thread_protocol::v2::Frame>("thread.v2.schema.json");
}

fn check<T: schemars::JsonSchema>(name: &str) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(name);
    let generated = serde_json::to_string_pretty(&schemars::schema_for!(T)).unwrap() + "\n";
    if std::env::var_os("UPDATE_THREAD_SCHEMA").is_some() {
        std::fs::write(&path, &generated).unwrap();
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), generated);
}
