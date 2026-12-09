//! M3 (the design notes, milestone B3): a no-lost-events soak test. Spawns
//! the real `jobs-core` binary (not an in-process fake) as `jobs-core
//! serve`, drives it over the actual `Content-Length`-framed JSON-RPC wire
//! protocol via `jobs_bridge`'s own framing helpers, and pushes 10,000
//! synthetic `record/event` requests through it. Three independent tallies
//! must all agree:
//!
//! 1. **sent** -- this test's own request counter (nothing to do with
//!    anything jobs-core reports about itself).
//! 2. **acked** -- how many of those got back a `{"ok": true}` response
//!    rather than an error.
//! 3. **on disk** -- the JSONL file's line count, read directly from disk
//!    by this test after the sidecar shuts down, completely bypassing
//!    `record/stats` (which only reports what jobs-record's own in-memory
//!    cache thinks happened).
//!
//! `record/stats` is checked too, but as a fourth, not a substitute for the
//! independent on-disk recount -- a store that lost writes but still
//! reported its stale in-memory count correctly would otherwise pass.
//!
//! The plan's 48h dogfood soak (the design notes, B3's breakpoint) is
//! The user's later check at work, on the real Mac build; this is the
//! automated proxy for it that a CI/local run can actually execute.
//!
//! **Why this test lives in `jobs-record/tests/` and not
//! `jobs-core/tests/`**, even though it is jobs-core's binary being
//! exercised: `./jobs verify` runs as `cargo run -p jobs-core -- verify`,
//! so the verify process *is* `target/debug/jobs-core.exe`. On Windows,
//! adding *any* integration test under `jobs-core/tests/` changes that
//! package's own build-unit graph enough that `cargo test --workspace`
//! decides the plain `jobs-core.exe` artifact needs relinking -- and
//! Windows refuses to let a running process overwrite its own executable
//! (`Acesso negado` / access denied), breaking `jobs verify` for every
//! milestone, not just this one. Confirmed by reproducing it with a
//! trivial no-op test file in that directory. Living in `jobs-record/tests/`
//! instead avoids the problem entirely -- jobs-record has no `[[bin]]`
//! target of its own to relink -- while still building and driving the real
//! `jobs-core` binary as an ordinary subprocess below.

use std::io::{BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use jobs_bridge::{read_frame, write_frame};
use serde_json::{json, Value};

const EVENT_COUNT: u64 = 10_000;

/// The workspace root: this crate's own manifest directory's parent (a
/// compile-time constant, not an artifact path -- reading it never asks
/// Cargo to (re)build anything, unlike `env!("CARGO_BIN_EXE_jobs-core")`,
/// deliberately not used here; see this file's module doc for why.
fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("jobs-record's manifest directory has a parent (the workspace root)")
        .to_path_buf()
}

/// Build (or confirm up to date) the `jobs-core` binary as its own,
/// separate `cargo build` invocation, the same pattern
/// `sidecarIntegration.test.ts`'s `buildJobsCore()` already uses on the TS
/// side -- a genuine no-op when the binary is already fresh.
fn build_jobs_core(root: &std::path::Path) {
    let output = Command::new("cargo")
        .args(["build", "--quiet", "-p", "jobs-core"])
        .current_dir(root)
        .output()
        .expect("cargo build should spawn");
    assert!(
        output.status.success(),
        "cargo build -p jobs-core failed:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn binary_path(root: &std::path::Path) -> PathBuf {
    let name = if cfg!(windows) {
        "jobs-core.exe"
    } else {
        "jobs-core"
    };
    let target = match std::env::var_os("CARGO_TARGET_DIR") {
        Some(t) if !t.is_empty() => root.join(t), // an absolute value replaces `root`
        _ => root.join("target"),
    };
    target.join("debug").join(name)
}

struct Sidecar {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl Sidecar {
    fn spawn(bin: &std::path::Path) -> Self {
        let mut child = Command::new(bin)
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("jobs-core serve should spawn");
        let stdin = child.stdin.take().expect("child has a stdin pipe");
        let stdout = BufReader::new(child.stdout.take().expect("child has a stdout pipe"));
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        }
    }

    /// Send one JSON-RPC request and block for its response's `result`,
    /// panicking on an error response (every call in this test is expected
    /// to succeed; a wrong param shape is a bug in the test itself, not
    /// something to tolerate).
    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .unwrap();
        write_frame(&mut self.stdin, &body).expect("write_frame should succeed");
        self.stdin.flush().expect("stdin flush should succeed");

        let frame = read_frame(&mut self.stdout)
            .expect("read_frame should succeed")
            .unwrap_or_else(|| panic!("sidecar closed its pipe answering '{method}' id {id}"));
        let response: Value = serde_json::from_str(&frame).expect("response is valid JSON");
        assert_eq!(
            response.get("id"),
            Some(&json!(id)),
            "response id must match the request id (no reordering across the bridge)"
        );
        if let Some(error) = response.get("error") {
            panic!("'{method}' (id {id}) returned an error: {error}");
        }
        response
            .get("result")
            .cloned()
            .unwrap_or_else(|| panic!("'{method}' (id {id}) had neither 'result' nor 'error'"))
    }

    fn shutdown(mut self) {
        let _ = self.call("shutdown", json!({}));
        let _ = self.child.wait();
    }
}

include!("support/scratch.rs");

#[test]
fn ten_thousand_events_through_the_bridge_are_all_stored_no_losses() {
    let storage_dir = scratch_register(std::env::temp_dir().join(format!(
        "jobs-record-soak-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    )));

    let root = workspace_root();
    build_jobs_core(&root);
    let mut sidecar = Sidecar::spawn(&binary_path(&root));

    let init = sidecar.call(
        "initialize",
        json!({ "protocolVersion": jobs_bridge::PROTOCOL_VERSION }),
    );
    assert_eq!(
        init.get("protocolVersion"),
        Some(&json!(jobs_bridge::PROTOCOL_VERSION))
    );

    let init_result = sidecar.call(
        "record/init",
        json!({ "storagePath": storage_dir.to_string_lossy() }),
    );
    assert_eq!(init_result["eventCount"], json!(0));

    // --- Tally 1: sent. Tally 2: acked. ---
    let mut sent: u64 = 0;
    let mut acked: u64 = 0;
    for i in 0..EVENT_COUNT {
        sent += 1;
        let result = sidecar.call(
            "record/event",
            json!({
                "source": "file",
                "kind": "file_save",
                "summary": format!("soak-event-{i}"),
                "at": i,
            }),
        );
        if result["ok"] == json!(true) {
            acked += 1;
        }
    }
    assert_eq!(sent, EVENT_COUNT);
    assert_eq!(acked, EVENT_COUNT, "every sent event must be acknowledged");

    // A fourth signal, checked but not trusted alone (see module doc): the
    // store's own in-memory count.
    let stats = sidecar.call("record/stats", json!({}));
    let reported_count = stats["eventCount"].as_u64().unwrap();
    assert_eq!(reported_count, EVENT_COUNT);

    sidecar.shutdown();

    // --- Tally 3: on disk, read independently after the process exits. ---
    let file_path = storage_dir.join("record.jsonl");
    let raw = std::fs::read_to_string(&file_path)
        .unwrap_or_else(|err| panic!("could not read {}: {err}", file_path.display()));
    let on_disk_count = raw.lines().filter(|line| !line.trim().is_empty()).count() as u64;

    assert_eq!(
        on_disk_count, EVENT_COUNT,
        "on-disk line count must equal what was sent -- independent of anything jobs-core reported about itself"
    );
    assert_eq!(sent, acked);
    assert_eq!(acked, on_disk_count);
    assert_eq!(on_disk_count, reported_count);

    // Every line must parse back as a well-formed event, and every summary
    // must be exactly what this test sent -- not just the right count, but
    // the right content, with nothing dropped, duplicated or reordered.
    let mut seen_indices: Vec<u64> = raw
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let event: Value = serde_json::from_str(line)
                .unwrap_or_else(|err| panic!("malformed event line: {err}\n{line}"));
            let summary = event["summary"].as_str().unwrap();
            summary
                .strip_prefix("soak-event-")
                .unwrap_or_else(|| panic!("unexpected summary: {summary}"))
                .parse::<u64>()
                .unwrap()
        })
        .collect();
    seen_indices.sort_unstable();
    let expected: Vec<u64> = (0..EVENT_COUNT).collect();
    assert_eq!(
        seen_indices, expected,
        "every event index 0..10000 must appear exactly once"
    );

    let _ = std::fs::remove_dir_all(&storage_dir);
}
