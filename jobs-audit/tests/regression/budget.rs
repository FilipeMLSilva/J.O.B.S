//! Budget and limits: exactly at the cap, one over the cap, the day boundary, concurrent callers, failed calls.
//! Counts are requests that reach the model, so every assertion also counts what the model actually saw.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use jobs_audit::{day_usage, BreachScope, BudgetGuard, BudgetLimits, SpendLog, SpendRow};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use jobs_pipeline::CancelToken;

/// 12:00:00 UTC.
const NOON: u64 = 1_791_547_200;
const DAY: u64 = 86_400;

include!("../support/scratch.rs");

fn fresh(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-reg-budget-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

struct Counting(Arc<AtomicU64>, bool);
impl ModelClient for Counting {
    fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        if self.1 {
            Ok("ok".into())
        } else {
            Err(ModelClientError("boom".into()))
        }
    }
}

fn guard(dir: &PathBuf, run: u64, day: u64, now: u64) -> (BudgetGuard, CancelToken) {
    let cancel = CancelToken::new();
    let g = BudgetGuard::with_clock(
        BudgetLimits {
            max_requests_per_run: run,
            max_requests_per_day: day,
        },
        SpendLog::for_storage(dir),
        "r",
        &cancel,
        Arc::new(move || now),
    );
    (g, cancel)
}

#[test]
fn a_run_limit_of_n_sends_exactly_n_and_refuses_n_plus_one() {
    for n in [1u64, 2, 7, 25] {
        let dir = fresh(&format!("n{n}"));
        let (g, cancel) = guard(&dir, n, 0, NOON);
        let seen = Arc::new(AtomicU64::new(0));
        let m = g.model(Counting(seen.clone(), true));
        for i in 0..n {
            assert!(m.complete("p").is_ok(), "request {} of {n}", i + 1);
        }
        assert!(
            !cancel.is_cancelled(),
            "exactly at the cap is not a breach yet"
        );
        assert!(g.breach().is_none());
        let over = m.complete("p");
        assert!(over.unwrap_err().0.starts_with("budget:"));
        assert_eq!(
            seen.load(Ordering::SeqCst),
            n,
            "the over-cap request never reaches the model"
        );
        assert!(cancel.is_cancelled());
        let b = g.breach().unwrap();
        assert_eq!((b.scope, b.limit, b.used), (BreachScope::Run, n, n));
        // Asking again keeps refusing, and writes one breach row, not one per ask.
        assert!(m.complete("p").is_err());
        assert_eq!(seen.load(Ordering::SeqCst), n);
        let (rows, _) = SpendLog::for_storage(&dir).read_all();
        assert_eq!(rows.iter().filter(|r| r.kind == "breach").count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn zero_means_unlimited_for_both_limits() {
    let dir = fresh("zero");
    let (g, cancel) = guard(&dir, 0, 0, NOON);
    let seen = Arc::new(AtomicU64::new(0));
    let m = g.model(Counting(seen.clone(), true));
    for _ in 0..200 {
        assert!(m.complete("p").is_ok());
    }
    assert!(!cancel.is_cancelled() && g.breach().is_none());
    assert_eq!(seen.load(Ordering::SeqCst), 200);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_failed_model_call_still_counts_against_the_cap() {
    let dir = fresh("fail");
    let (g, _c) = guard(&dir, 2, 0, NOON);
    let seen = Arc::new(AtomicU64::new(0));
    let m = g.model(Counting(seen.clone(), false));
    assert_eq!(m.complete("p").unwrap_err().0, "boom");
    assert_eq!(m.complete("p").unwrap_err().0, "boom");
    assert!(
        m.complete("p").unwrap_err().0.starts_with("budget:"),
        "a flaky model cannot be retried past the cap"
    );
    assert_eq!(seen.load(Ordering::SeqCst), 2);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn the_day_limit_is_exactly_at_the_cap_one_under_and_one_over() {
    for (already, expect_ok) in [(1u64, true), (2, false), (3, false)] {
        let dir = fresh(&format!("day{already}"));
        let log = SpendLog::for_storage(&dir);
        for _ in 0..already {
            log.append(&SpendRow::call(NOON - 60, "earlier", 1, 1, true))
                .unwrap();
        }
        let (g, _c) = guard(&dir, 0, 2, NOON);
        let seen = Arc::new(AtomicU64::new(0));
        let m = g.model(Counting(seen.clone(), true));
        assert_eq!(
            m.complete("p").is_ok(),
            expect_ok,
            "{already} already spent, limit 2"
        );
        assert_eq!(seen.load(Ordering::SeqCst), u64::from(expect_ok));
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn the_day_rolls_over_at_midnight_utc_and_yesterdays_spend_does_not_count() {
    let midnight = (NOON / DAY) * DAY;
    let dir = fresh("midnight");
    let log = SpendLog::for_storage(&dir);
    for _ in 0..5 {
        log.append(&SpendRow::call(midnight - 1, "late", 1, 1, true))
            .unwrap();
    }
    assert_eq!(day_usage(&log, midnight - 1).requests, 5);
    assert_eq!(
        day_usage(&log, midnight).requests,
        0,
        "one second later it is a new day"
    );
    let (g, _c) = guard(&dir, 0, 3, midnight);
    let m = g.model(Counting(Arc::new(AtomicU64::new(0)), true));
    for _ in 0..3 {
        assert!(m.complete("p").is_ok());
    }
    assert!(m.complete("p").is_err());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_corrupt_spend_log_line_does_not_stop_a_run_or_hide_the_other_rows() {
    let dir = fresh("corrupt");
    let log = SpendLog::for_storage(&dir);
    log.append(&SpendRow::call(NOON - 5, "earlier", 1, 1, true))
        .unwrap();
    let mut text = fs::read_to_string(log.path()).unwrap();
    text.push_str("{this is not json\n\u{0}\u{0}\u{0}\n");
    fs::write(log.path(), text).unwrap();
    log.append(&SpendRow::call(NOON - 4, "earlier", 1, 1, true))
        .unwrap();
    let (rows, bad) = log.read_all();
    assert_eq!(rows.len(), 2);
    assert!(bad >= 1, "the damaged lines are counted, not hidden");
    assert_eq!(day_usage(&log, NOON).requests, 2);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn many_callers_at_once_still_send_exactly_the_limit() {
    let dir = fresh("threads");
    let (g, _c) = guard(&dir, 40, 0, NOON);
    let seen = Arc::new(AtomicU64::new(0));
    let model = Arc::new(g.model(Counting(seen.clone(), true)));
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let m = model.clone();
            std::thread::spawn(move || (0..20).filter(|_| m.complete("p").is_ok()).count())
        })
        .collect();
    let answered: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
    assert_eq!(answered, 40);
    assert_eq!(
        seen.load(Ordering::SeqCst),
        40,
        "160 asked, 40 sent: the cap holds under contention"
    );
    assert_eq!(g.run_requests(), 40);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_spend_log_that_cannot_be_written_is_counted_and_the_run_cap_still_holds() {
    // The log path is a directory, so every append fails.
    let dir = fresh("unwritable");
    let log = SpendLog::for_storage(&dir);
    fs::create_dir_all(log.path()).unwrap();
    let (g, _c) = guard(&dir, 2, 5, NOON);
    let seen = Arc::new(AtomicU64::new(0));
    let m = g.model(Counting(seen.clone(), true));
    assert!(m.complete("p").is_ok() && m.complete("p").is_ok());
    assert!(m.complete("p").is_err());
    assert!(
        g.log_errors() > 0,
        "the failed writes are reported, not swallowed"
    );
    assert_eq!(seen.load(Ordering::SeqCst), 2);
    let _ = fs::remove_dir_all(&dir);
}
