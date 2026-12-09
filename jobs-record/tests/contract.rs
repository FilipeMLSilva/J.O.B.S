//! Contract tests for milestone B3 (the design notes): the four properties
//! the local record's record must hold, read against VISION's own record
//! contract as a spec (`events -> episodes -> threads`; "pause = marked
//! gap, never an idle day") without importing any of VISION's code.

use jobs_record::{
    retention_cutoff_ms, segment, Event, EventKind, GapKind, RecordStore, Source,
    DEFAULT_RETENTION_DAYS,
};

include!("support/scratch.rs");

fn temp_store_path(name: &str) -> std::path::PathBuf {
    scratch_register(std::env::temp_dir().join(format!(
        "jobs-record-contract-{}-{name}",
        std::process::id()
    )))
    .join("record.jsonl")
}

// --- Contract 1: a gap is never shown as idle when it was an explicit pause ---

#[test]
fn a_pause_gap_is_never_classified_as_idle() {
    let events = vec![
        Event::new(Source::File, EventKind::FileSave, "saved main.rs", 1_000),
        Event::new(Source::Session, EventKind::Pause, "paused", 1_500),
        // A gap far shorter than the idle threshold below -- would never
        // trip an idle boundary on its own -- but the pause before it must
        // still mark it, never silently fold it back into one episode.
        Event::new(Source::File, EventKind::FileSave, "resumed", 1_600),
    ];
    let seg = segment(&events, 900); // 900s idle threshold; the gap here is 0.1s.
    assert_eq!(seg.gaps.len(), 1);
    assert_eq!(seg.gaps[0].kind, GapKind::Paused);
    assert_eq!(seg.episodes.len(), 2);
}

#[test]
fn an_unexplained_long_gap_is_idle_not_paused() {
    let events = vec![
        Event::new(Source::File, EventKind::FileSave, "a", 0),
        Event::new(Source::File, EventKind::FileSave, "b", 10 * 60 * 1000), // 10 min later
    ];
    let seg = segment(&events, 5 * 60); // 5 minute idle threshold
    assert_eq!(seg.gaps.len(), 1);
    assert_eq!(seg.gaps[0].kind, GapKind::Idle);
}

// --- Contract 2: episode boundaries ---

#[test]
fn events_within_the_idle_threshold_stay_in_one_episode() {
    let events = vec![
        Event::new(Source::Git, EventKind::GitCommit, "a", 0),
        Event::new(Source::Git, EventKind::GitCommit, "b", 60_000),
        Event::new(Source::Git, EventKind::GitCommit, "c", 120_000),
    ];
    let seg = segment(&events, 300);
    assert_eq!(seg.episodes.len(), 1);
    assert_eq!(seg.episodes[0].events.len(), 3);
    assert!(seg.gaps.is_empty());
}

#[test]
fn a_terminal_without_shell_integration_is_marked_not_observable_never_idle() {
    // Kink #16: the record says a terminal wasn't observable rather than
    // showing it as idle. The event itself carries that fact regardless of
    // segmentation -- it is never dropped or reinterpreted as silence.
    let events = vec![Event::new(
        Source::Terminal,
        EventKind::TerminalNotObservable,
        "integrated terminal: no shell integration",
        0,
    )];
    let seg = segment(&events, 60);
    assert_eq!(seg.episodes.len(), 1);
    assert_eq!(
        seg.episodes[0].events[0].kind,
        EventKind::TerminalNotObservable
    );
}

// --- Contract 3: 90-day retention cutoff ---

#[test]
fn retention_cutoff_purges_only_content_older_than_the_window() {
    let path = temp_store_path("retention");
    let mut store = RecordStore::open(&path).unwrap();

    let now_ms: u64 = 1_700_000_000_000;
    let day_ms = 24 * 60 * 60 * 1000;
    let old_at = now_ms - (DEFAULT_RETENTION_DAYS + 1) * day_ms;
    let recent_at = now_ms - (DEFAULT_RETENTION_DAYS - 1) * day_ms;

    store
        .append(Event::new(Source::File, EventKind::FileSave, "old", old_at))
        .unwrap();
    store
        .append(Event::new(
            Source::File,
            EventKind::FileSave,
            "recent",
            recent_at,
        ))
        .unwrap();
    assert_eq!(store.len(), 2);

    let cutoff = retention_cutoff_ms(now_ms, DEFAULT_RETENTION_DAYS);
    let purged = store.purge_before(cutoff).unwrap();
    assert_eq!(purged, 1);
    assert_eq!(store.len(), 1);
    assert_eq!(store.all()[0].summary, "recent");

    // Reopen from disk -- retention must be durable, not just in-memory.
    let reopened = RecordStore::open(&path).unwrap();
    assert_eq!(reopened.len(), 1);

    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

// --- Contract 4: masked secrets never stored ---

#[test]
fn a_planted_secret_is_never_stored_raw() {
    let path = temp_store_path("secrets");
    let mut store = RecordStore::open(&path).unwrap();

    let token = format!("ghp_{}", "A".repeat(36));
    let event = Event::new(
        Source::Terminal,
        EventKind::TerminalCommand,
        format!("git push https://{token}@github.com/example/repo.git"),
        1_000,
    );
    store.append(event).unwrap();

    assert!(!store.all()[0].summary.contains(&token));

    // Check the bytes on disk too, not just the in-memory copy -- the whole
    // point is that the raw token never reaches persisted storage.
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(!raw.contains(&token));

    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}
