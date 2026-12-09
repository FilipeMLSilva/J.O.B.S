//! Found by the real-window E2E: the Health report's one-line summary read "J.O.B.S is needs attention: ..." (the status word
//! carries its own verb). Every status must read as a sentence.

use jobs_health::{build, Inputs, LedgerState, Status};
use jobs_incident::sanitize::KnownValues;

const NOW: u64 = 1_790_683_200;

fn inputs() -> Inputs {
    let mut i = Inputs::empty(NOW);
    i.storage_present = true;
    i.runs_30d = 12;
    i.requests_30d = 90;
    i.traces = 12;
    i.ledger = LedgerState::Readable {
        decisions_30d: 9,
        approvals_30d: 4,
        open_old: 0,
    };
    i
}

#[test]
fn a_report_that_needs_attention_does_not_say_is_needs_attention() {
    let mut i = inputs();
    i.failed_requests_30d = 60; // the model failing: a warning
    let r = build(&i, KnownValues::default());
    assert_eq!(r.status, Status::Attention);
    assert!(
        r.summary_line.starts_with("J.O.B.S needs attention:"),
        "{}",
        r.summary_line
    );
    assert!(!r.summary_line.contains("is needs"), "{}", r.summary_line);
}

#[test]
fn the_other_statuses_still_read_as_is_healthy_and_is_broken() {
    let r = build(&inputs(), KnownValues::default());
    if r.status == Status::Healthy {
        assert!(
            r.summary_line.starts_with("J.O.B.S is healthy:"),
            "{}",
            r.summary_line
        );
    }
    let mut broken = inputs();
    broken.ledger = LedgerState::Unreadable;
    broken.incidents = (0..6)
        .map(|n| (NOW - n * 3600, "wizard".to_string()))
        .collect();
    let b = build(&broken, KnownValues::default());
    assert_eq!(b.status, Status::Broken);
    assert!(
        b.summary_line.starts_with("J.O.B.S is broken:"),
        "{}",
        b.summary_line
    );
}
