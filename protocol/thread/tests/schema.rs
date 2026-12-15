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
    // Other workspace packages enable serde_json/preserve_order. Keep the
    // standalone generator's key order in both builds, including nested maps.
    let mut schema = schemars::schema_for!(T);
    if let Some(root) = schema.as_object_mut() {
        root.sort_keys();
        for value in root.values_mut() {
            value.sort_all_objects();
        }
    }
    let generated = serde_json::to_string_pretty(&schema).unwrap() + "\n";
    if std::env::var_os("UPDATE_THREAD_SCHEMA").is_some() {
        std::fs::write(&path, &generated).unwrap();
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), generated);
}
