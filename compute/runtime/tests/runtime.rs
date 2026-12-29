// Only operate on synthetic checkouts. The child has no interpreter, shell
// lookup path, user environment or installed service state.
#![allow(clippy::unwrap_used)]

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::Value;
use serde_json::json;
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::process::Command;
use std::process::Output;
use std::process::Stdio;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn run(&self, mode: &str, bytes: &[u8]) -> Output {
        let mut child = Command::new(env!("CARGO_BIN_EXE_weave-runtime"))
            .arg(mode)
            .current_dir(&self.0)
            .env_clear()
            .env("PATH", "/nonexistent")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(bytes).unwrap();
        child.wait_with_output().unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn rules() -> Value {
    json!({"names":[".env"],"directories":["build"],"prefixes":[],"suffixes":[]})
}
const NAME: &str = "weave-work-00000000-1111-2222-3333-444444444444";

#[test]
fn small_copy_round_trips_modes_and_refuses_aliases() {
    let f = Fixture::new();
    let copy = |files: Value| {
        let input = json!([format!("/var/tmp/{NAME}"), rules(), files]);
        f.run("copy", STANDARD.encode(input.to_string()).as_bytes())
    };
    let files = json!([["build", "AAE=", true], ["src/π", "eA==", false]]);
    let installed = copy(files.clone());
    assert!(installed.status.success());
    assert_eq!(installed.stdout, b"weave-installed\n");
    assert!(!copy(files.clone()).status.success());
    let dir = f.0.join(NAME);
    assert_eq!(
        fs::metadata(dir.join("build"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    fs::write(dir.join(".ENV"), "private").unwrap();
    let out = copy(Value::Null);
    assert_eq!(serde_json::from_slice::<Value>(&out.stdout).unwrap(), files);
    symlink(".ENV", dir.join("link")).unwrap();
    assert!(!copy(Value::Null).status.success());
    fs::remove_file(dir.join("link")).unwrap();
    fs::hard_link(dir.join(".ENV"), dir.join("alias")).unwrap();
    assert!(!copy(Value::Null).status.success());
}

fn frame(header: Value) -> Vec<u8> {
    let json = header.to_string();
    let mut packet = (json.len() as u32).to_be_bytes().to_vec();
    packet.extend([0; 4]);
    packet.extend(json.as_bytes());
    packet
}

#[test]
fn partial_headers_and_duplicate_overlay_entries_cannot_seal() {
    let f = Fixture::new();
    let open = frame(json!({"kind":"open","mode":"install","delta":1,"name":NAME,"rules":rules()}));
    let out = f.run("replica", &open);
    assert!(out.status.success());
    let reply: Value = serde_json::from_slice(&out.stdout[8..]).unwrap();
    let empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    assert_eq!(reply["digest"], empty);
    let mut partial = open.clone();
    partial.push(0);
    assert!(!f.run("replica", &partial).status.success());
    let row = json!({"path":"x","id":empty,"size":0,"executable":false});
    let mut packet = open;
    packet.extend(frame(
        json!({"kind":"overlay","previous":empty,"remove":[],"files":[row,row],"root":empty}),
    ));
    let out = f.run("replica", &packet);
    assert!(!out.status.success());
    assert!(
        String::from_utf8(out.stderr)
            .unwrap()
            .contains("invalid manifest")
    );
    assert!(!f.0.join(NAME).join("x").exists());
}
