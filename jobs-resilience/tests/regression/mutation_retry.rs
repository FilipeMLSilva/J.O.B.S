//! Mutation-killing tests for `retry.rs` and `notes.rs`: the wait between tries, the next-step text per error, the `via`
//! of a give-up, and the cap on queued notes. The notes queue and the tunables are process-global, so these take turns.

use jobs_resilience::tunables::{clear_overrides, set_overrides};
use jobs_resilience::{drain_notes, is_transient_io, note, retry_io, Note};
use std::collections::BTreeMap;
use std::io;
use std::sync::Mutex;
use std::time::Instant;

static LOCK: Mutex<()> = Mutex::new(());

fn busy() -> io::Error {
    io::Error::from_raw_os_error(if cfg!(windows) { 5 } else { 16 })
}

fn set(attempts: u64, base_ms: u64) {
    let mut m = BTreeMap::new();
    m.insert("retry.storage.attempts".to_string(), attempts);
    m.insert("retry.storage.baseMs".to_string(), base_ms);
    assert!(set_overrides(&m).is_empty());
}

fn fail_with(e: impl Fn() -> io::Error) -> (String, jobs_resilience::Note) {
    let err = retry_io::<()>("store", || Err(e())).unwrap_err();
    let mut notes = drain_notes();
    assert_eq!(notes.len(), 1);
    (err.to_string(), notes.remove(0))
}

#[test]
fn the_wait_doubles_between_tries() {
    let _g = LOCK.lock().unwrap();
    drain_notes();
    set(3, 200);
    let started = Instant::now();
    let _ = retry_io::<()>("store", || Err(busy()));
    let waited = started.elapsed().as_millis();
    clear_overrides();
    drain_notes();
    // 200 ms, then 400 ms: 600 ms in all. Halving gives 300 ms, no doubling-from-zero gives 1200 ms; the window leaves ~500 ms of headroom for a loaded machine.
    assert!((580..1100).contains(&waited), "waited {waited} ms");
}

#[test]
fn a_give_up_after_one_try_says_none_and_after_several_says_retry() {
    let _g = LOCK.lock().unwrap();
    drain_notes();
    set(3, 5);
    let (text, n) = fail_with(|| io::Error::other("boom"));
    assert_eq!((n.outcome, n.attempts, n.via), ("gave-up", 1, "none"));
    assert!(text.contains("after 1 try:"), "{text}");
    let (text, n) = fail_with(busy);
    assert_eq!((n.outcome, n.attempts, n.via), ("gave-up", 3, "retry"));
    assert!(text.contains("after 3 tries:"), "{text}");
    clear_overrides();
}

#[test]
fn the_next_step_matches_the_error() {
    let _g = LOCK.lock().unwrap();
    drain_notes();
    set(1, 5);
    for raw in [112, 28] {
        let (text, _) = fail_with(|| io::Error::from_raw_os_error(raw));
        assert!(text.contains("Free some disk space"), "{raw}: {text}");
    }
    let (text, _) = fail_with(|| io::Error::new(io::ErrorKind::PermissionDenied, "no"));
    assert!(text.contains("Close anything that has"), "{text}");
    let (text, _) = fail_with(|| io::Error::new(io::ErrorKind::NotFound, "no"));
    assert!(text.contains("parent is missing"), "{text}");
    let (text, _) = fail_with(|| io::Error::other("no"));
    assert!(
        text.contains("is writable and the drive has free space"),
        "{text}"
    );
    assert!(!text.contains("missing"), "{text}");
    clear_overrides();
}

#[test]
fn an_error_number_is_transient_only_on_its_own_platform() {
    for raw in [5, 32, 33] {
        assert_eq!(
            is_transient_io(&io::Error::from_raw_os_error(raw)),
            cfg!(windows),
            "{raw}"
        );
    }
    for raw in [16, 26, 11] {
        assert_eq!(
            is_transient_io(&io::Error::from_raw_os_error(raw)),
            cfg!(unix),
            "{raw}"
        );
    }
    assert!(!is_transient_io(&io::Error::from_raw_os_error(112)));
}

#[test]
fn the_notes_queue_holds_exactly_its_cap() {
    let _g = LOCK.lock().unwrap();
    drain_notes();
    for i in 0..205 {
        note(Note {
            kind: "storage_write_retry",
            outcome: "recovered",
            attempts: 2,
            subject: format!("s{i}"),
            via: "retry",
            sample: String::new(),
        });
    }
    let kept = drain_notes();
    assert_eq!(kept.len(), 200);
    assert_eq!(kept[199].subject, "s199");
}
