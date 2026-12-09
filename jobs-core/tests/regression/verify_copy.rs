//! `jobs verify` must not run from the binary its own `cargo test` step relinks (Windows: "failed to remove file"). A fake workspace
//! holds a copy of the real binary in `target/debug/`; `verify` is started from there and, while its checks are "running", the test
//! replaces that file the way cargo's relink does.

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

include!("../support/scratch.rs");

#[test]
fn verify_runs_from_a_copy_and_leaves_the_cargo_target_binary_free_to_relink() {
    let ws = scratch_register(
        std::env::temp_dir().join(format!("jobs-verify-copy-{}", std::process::id())),
    );
    let _ = std::fs::remove_dir_all(&ws);
    let debug = ws.join("target").join("debug");
    std::fs::create_dir_all(&debug).unwrap();
    std::fs::write(ws.join("Cargo.toml"), "[workspace]\n").unwrap();
    let exe = debug.join(format!("jobs-core{}", std::env::consts::EXE_SUFFIX));
    std::fs::copy(env!("CARGO_BIN_EXE_jobs-core"), &exe).unwrap();

    let mut child = Command::new(&exe)
        .arg("verify")
        .env("JOBS_VERIFY_DRY", "hold")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    out.read_line(&mut line).unwrap();
    let ran_from = line
        .trim()
        .strip_prefix("READY ")
        .expect("the checks started")
        .to_string();
    assert!(
        ran_from.contains("verify-copy"),
        "the checks must run from target/verify-copy, ran from {ran_from}"
    );
    assert!(
        std::path::Path::new(&ran_from).starts_with(ws.join("target").join("verify-copy")),
        "{ran_from}"
    );

    // The first process is still alive, waiting for the copy. Relinking means removing and recreating the original name.
    let _ = std::fs::remove_file(&exe);
    std::fs::write(&exe, b"relinked")
        .expect("the cargo target binary is free to relink while verify runs");

    child.stdin.take().unwrap().write_all(b"\n").unwrap();
    assert!(
        child.wait().unwrap().success(),
        "the copy's exit code is the command's"
    );
    let _ = std::fs::remove_dir_all(&ws);
}
