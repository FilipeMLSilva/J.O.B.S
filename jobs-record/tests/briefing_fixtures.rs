//! Golden fixture tests for milestone B4 (the design notes): given a fixed
//! set of events and a fixed `(since_ms, now_ms)` window, `build_briefing`
//! must produce an *exact*, previously-worked-out `Briefing` -- not "close
//! enough". Three scenarios: a realistic multi-project session exercising
//! every field at once, an explicit check that a Paused gap is labelled
//! "not recorded (paused)" and a plain idle gap is never labelled anything
//! ("never idle"), and the empty record, said honestly.

use jobs_record::{build_briefing, Event, EventKind, NotRecordedReason, Source};

const IDLE_THRESHOLD_SECS: u64 = 600; // 10 minutes

// --- Scenario 1: a realistic session, every field exercised at once ---
//
// Timeline (relative to `since_ms = 0` for readability):
//
//   t=0           file_open  web-portal/index.ts           <- episode 1 starts
//   t=240_000     file_save  web-portal/index.ts
//   t=300_000     git_commit "abc123"                       <- attributed to web-portal (nearest preceding file event)
//                                                             <- episode 1 ends
//                                                             (idle gap of 700_000ms follows: no label -- "never idle")
//   t=1_000_000   file_open  docs/README.md                 <- episode 2, alone: 0ms duration
//                                                             (idle gap of 1_000_000ms follows: no label)
//   t=2_000_000   file_open  orders-api/src/export.ts       <- episode 3 starts
//   t=2_000_500   git_branch "refactor/export"
//   t=2_060_000   file_save  orders-api/src/export.ts
//   t=2_070_000   pause                                      <- episode 3 ends (Paused gap: 1_200_000ms)
//   t=3_270_000   resume                                     <- episode 4 starts
//   t=3_275_000   file_save  orders-api/src/export.ts       <- episode 4 ends; this is "left off"
//
//   sidecar_down_ms = 300_000 (supplied by the caller, not derivable from events)
//   now_ms = 4_275_000
//
// Expected:
//   - left_off: project "orders-api", file ".../export.ts", branch
//     "refactor/export", at 3_275_000 -- the single most recent file event
//     across all of history, independent of the window.
//   - project_time: web-portal 300_000ms, orders-api 75_000ms (70_000 +
//     5_000 across its two episodes), docs 0ms (touched once, no observed
//     duration -- never a fabricated estimate) -- sorted by ms descending.
//   - not_recorded: paused 1_200_000ms, then sidecar_down 300_000ms. The
//     700_000ms and 1_000_000ms idle gaps appear nowhere.
//   - open_threads: orders-api (never committed) and docs (never
//     committed) are open; web-portal is not, because its one commit
//     landed after its last file touch. Sorted by last_at descending.
//   - pending_count passes straight through.

fn scenario_events() -> Vec<Event> {
    vec![
        Event::new(
            Source::File,
            EventKind::FileOpen,
            "/repo/web-portal/index.ts",
            0,
        ),
        Event::new(
            Source::File,
            EventKind::FileSave,
            "/repo/web-portal/index.ts",
            240_000,
        ),
        Event::new(Source::Git, EventKind::GitCommit, "abc123", 300_000),
        Event::new(
            Source::File,
            EventKind::FileOpen,
            "/repo/docs/README.md",
            1_000_000,
        ),
        Event::new(
            Source::File,
            EventKind::FileOpen,
            "/repo/orders-api/src/export.ts",
            2_000_000,
        ),
        Event::new(
            Source::Git,
            EventKind::GitBranch,
            "refactor/export",
            2_000_500,
        ),
        Event::new(
            Source::File,
            EventKind::FileSave,
            "/repo/orders-api/src/export.ts",
            2_060_000,
        ),
        Event::new(Source::Session, EventKind::Pause, "paused", 2_070_000),
        Event::new(Source::Session, EventKind::Resume, "resumed", 3_270_000),
        Event::new(
            Source::File,
            EventKind::FileSave,
            "/repo/orders-api/src/export.ts",
            3_275_000,
        ),
    ]
}

#[test]
fn golden_session_left_off_is_the_most_recent_file_event_with_its_branch() {
    let briefing = scenario_events_briefing();
    let left_off = briefing.left_off.expect("a file event was recorded");
    assert_eq!(left_off.project.as_deref(), Some("orders-api"));
    assert_eq!(left_off.file, "/repo/orders-api/src/export.ts");
    assert_eq!(left_off.branch.as_deref(), Some("refactor/export"));
    assert_eq!(left_off.at, 3_275_000);
}

#[test]
fn golden_session_project_time_matches_exactly() {
    let briefing = scenario_events_briefing();
    let times: Vec<(String, u64)> = briefing
        .project_time
        .iter()
        .map(|p| (p.project.clone(), p.ms))
        .collect();
    assert_eq!(
        times,
        vec![
            ("web-portal".to_string(), 300_000),
            ("orders-api".to_string(), 75_000),
            ("docs".to_string(), 0),
        ]
    );
}

#[test]
fn golden_session_not_recorded_has_paused_then_sidecar_down_and_nothing_idle() {
    let briefing = scenario_events_briefing();
    assert_eq!(
        briefing.not_recorded.len(),
        2,
        "expected exactly paused + sidecar_down, no idle entry"
    );
    assert_eq!(briefing.not_recorded[0].reason, NotRecordedReason::Paused);
    assert_eq!(briefing.not_recorded[0].ms, 1_200_000);
    assert_eq!(
        briefing.not_recorded[1].reason,
        NotRecordedReason::SidecarDown
    );
    assert_eq!(briefing.not_recorded[1].ms, 300_000);
}

#[test]
fn golden_session_open_threads_exclude_only_the_committed_project() {
    let briefing = scenario_events_briefing();
    let threads: Vec<(String, u64, u64)> = briefing
        .open_threads
        .iter()
        .map(|t| (t.project.clone(), t.last_at, t.idle_ms))
        .collect();
    assert_eq!(
        threads,
        vec![
            ("orders-api".to_string(), 3_275_000, 1_000_000),
            ("docs".to_string(), 1_000_000, 3_275_000),
        ],
        "web-portal must not appear: its commit landed after its last file touch"
    );
}

#[test]
fn golden_session_pending_count_and_event_count_pass_through() {
    let briefing = scenario_events_briefing();
    assert_eq!(briefing.pending_count, 2);
    assert_eq!(briefing.event_count, 10);
}

fn scenario_events_briefing() -> jobs_record::Briefing {
    let events = scenario_events();
    build_briefing(&events, 0, 4_275_000, 300_000, 2, IDLE_THRESHOLD_SECS)
}

// --- Scenario 2: the empty record, said honestly ---

#[test]
fn an_empty_record_produces_an_honest_empty_briefing() {
    let briefing = build_briefing(&[], 0, 1_000_000, 0, 0, IDLE_THRESHOLD_SECS);
    assert_eq!(briefing.event_count, 0);
    assert_eq!(
        briefing.left_off, None,
        "no file event ever recorded -- must not invent one"
    );
    assert!(briefing.project_time.is_empty());
    assert!(
        briefing.not_recorded.is_empty(),
        "no pause, no known sidecar-down window -- nothing to report"
    );
    assert!(briefing.open_threads.is_empty());
    assert_eq!(briefing.pending_count, 0);
}

// --- Scenario 3: an idle gap alone, outside the fuller scenario above --
// isolates the "never idle" rule so it is not only visible as an absence
// inside a bigger fixture.

#[test]
fn a_long_unexplained_gap_with_no_pause_signal_is_never_labelled_not_recorded() {
    let events = vec![
        Event::new(
            Source::File,
            EventKind::FileSave,
            "/repo/orders-api/src/export.ts",
            0,
        ),
        // 20 minutes later, far past the 10-minute idle threshold, with no
        // Pause/Resume bracketing it anywhere in the record.
        Event::new(
            Source::File,
            EventKind::FileSave,
            "/repo/orders-api/src/export.ts",
            20 * 60 * 1000,
        ),
    ];
    let briefing = build_briefing(&events, 0, 20 * 60 * 1000, 0, 0, IDLE_THRESHOLD_SECS);
    assert!(
        briefing.not_recorded.is_empty(),
        "an ordinary idle gap must never appear in not_recorded -- it is not paused and not a known sidecar-down window"
    );
}
