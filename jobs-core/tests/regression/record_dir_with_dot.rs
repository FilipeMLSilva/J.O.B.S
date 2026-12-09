//! `record/init` with a storage DIRECTORY whose name has a dot (VS Code's global storage folder for an extension without a
//! publisher is `undefined_publisher.jobs`). Found by the real-window E2E: the folder was opened as if it were the record
//! file, and every start of J.O.B.S logged "record store io error: access denied". Real binary, real framing, real folder.

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::Duration;

fn frame(id: u32, method: &str, params: &str) -> Vec<u8> {
    let body = format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"{method}","params":{params}}}"#);
    format!("Content-Length: {}\r\n\r\n{}", body.len(), body).into_bytes()
}

include!("../support/scratch.rs");

#[test]
fn a_storage_directory_with_a_dot_in_its_name_is_a_directory() {
    let base = scratch_register(
        std::env::temp_dir().join(format!("jobs-record-dot-{}", std::process::id())),
    );
    let dir = base.join("undefined_publisher.jobs");
    std::fs::create_dir_all(&dir).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_jobs-core"))
        .arg("serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("start the sidecar");
    let mut stdin = child.stdin.take().unwrap();
    let path = dir
        .to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/");
    stdin
        .write_all(&frame(
            1,
            "record/init",
            &format!(r#"{{"storagePath":"{path}"}}"#),
        ))
        .unwrap();
    stdin.flush().unwrap();
    let mut out = child.stdout.take().unwrap();
    let mut got = Vec::new();
    let mut buf = [0u8; 512];
    let started = std::time::Instant::now();
    while started.elapsed() < Duration::from_secs(20) {
        let n = out.read(&mut buf).unwrap_or(0);
        if n == 0 {
            break;
        }
        got.extend_from_slice(&buf[..n]);
        if String::from_utf8_lossy(&got).contains(r#""id":1"#) {
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    let text = String::from_utf8_lossy(&got).to_string();
    let file_made = dir.join("record.jsonl").exists() || dir.is_dir();
    let _ = std::fs::remove_dir_all(&base);
    assert!(
        text.contains(r#""ok":true"#),
        "record/init must succeed on a directory named with a dot, got: {text}"
    );
    assert!(
        file_made && !text.contains("io error"),
        "no io error expected: {text}"
    );
}
