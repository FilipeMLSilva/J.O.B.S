//! M2 gate (the design notes D5): a planted breach stops the run at exactly
//! the limit. Prints `budget breach: stopped at limit`.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use jobs_audit::{
    day_usage, write_breach_report, BreachScope, BudgetGuard, BudgetLimits, SpendLog, SpendRow,
};
use jobs_pipeline::dev::sandbox::{
    FixtureGitInspector, FixtureTicketSource, ScriptedCodingAgent, SANDBOX_TICKET_ID,
};
use jobs_pipeline::dev::{DevPipeline, PipelineOutcome};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use jobs_pipeline::CancelToken;

const NOW: u64 = 1_788_220_800 + 3_600;

include!("support/scratch.rs");

fn fresh(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-budget-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn clock() -> Arc<dyn Fn() -> u64 + Send + Sync> {
    Arc::new(|| NOW)
}

/// Counts how many requests actually reached the model.
struct Counting(Arc<AtomicU64>);
impl ModelClient for Counting {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(format!("echo {prompt}"))
    }
}

#[test]
fn per_run_limit_sends_exactly_the_limit_then_trips_the_token() {
    let dir = fresh("run");
    let cancel = CancelToken::new();
    let limits = BudgetLimits {
        max_requests_per_run: 3,
        max_requests_per_day: 0,
    };
    let guard =
        BudgetGuard::with_clock(limits, SpendLog::for_storage(&dir), "r1", &cancel, clock());
    let sent = Arc::new(AtomicU64::new(0));
    let model = guard.model(Counting(sent.clone()));

    let mut answered = 0;
    let mut loops = 0;
    while !cancel.is_cancelled() && loops < 100 {
        loops += 1;
        if model.complete("hello").is_ok() {
            answered += 1;
        }
    }
    assert_eq!(answered, 3);
    assert_eq!(
        sent.load(Ordering::SeqCst),
        3,
        "the 4th request is never sent"
    );
    let b = guard.breach().expect("breach recorded");
    assert_eq!((b.scope, b.limit, b.used), (BreachScope::Run, 3, 3));
    assert!(b.reason().starts_with("budget:"));

    // The log carries 3 counted calls and the breach; chars are counted.
    let (rows, _) = SpendLog::for_storage(&dir).read_all();
    assert_eq!(rows.iter().filter(|r| r.kind == "call").count(), 3);
    assert_eq!(rows.iter().filter(|r| r.kind == "breach").count(), 1);
    assert_eq!(rows.iter().find(|r| r.kind == "call").unwrap().in_chars, 5);
    assert_eq!(day_usage(&SpendLog::for_storage(&dir), NOW).requests, 3);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn per_day_limit_counts_earlier_runs_and_stops_a_real_pipeline() {
    let dir = fresh("day");
    let log = SpendLog::for_storage(&dir);
    // Two requests already spent today by an earlier run; limit is 2.
    log.append(&SpendRow::run(NOW - 600, "earlier")).unwrap();
    for _ in 0..2 {
        log.append(&SpendRow::call(NOW - 500, "earlier", 10, 10, true))
            .unwrap();
    }
    // A request from yesterday must not count.
    log.append(&SpendRow::call(NOW - 86_400 * 2, "old", 10, 10, true))
        .unwrap();

    let cancel = CancelToken::new();
    let limits = BudgetLimits {
        max_requests_per_run: 0,
        max_requests_per_day: 2,
    };
    let guard = BudgetGuard::with_clock(limits, log.clone(), "r2", &cancel, clock());
    let sent = Arc::new(AtomicU64::new(0));
    let pipeline = DevPipeline::new(
        FixtureTicketSource,
        guard.model(Counting(sent.clone())),
        ScriptedCodingAgent::new(),
        FixtureGitInspector,
    );
    let run = pipeline.run_with_cancel(SANDBOX_TICKET_ID, &cancel);

    assert!(
        matches!(run.outcome, PipelineOutcome::Stopped { .. }),
        "expected Stopped, got {:?}",
        run.outcome
    );
    assert_eq!(sent.load(Ordering::SeqCst), 0, "no request past the limit");
    let b = guard.breach().expect("breach");
    assert_eq!((b.scope, b.limit, b.used), (BreachScope::Day, 2, 2));

    // The stop has an incident report that carries the reason and no company data.
    let reports = dir.join("incident-reports");
    let path = write_breach_report(&reports, &b, "win32-x64", "0.1.0", NOW).unwrap();
    let text = fs::read_to_string(path).unwrap();
    assert!(text.contains("budget_exceeded"));
    assert!(text.contains("per-day limit of 2"));
    println!("budget breach: stopped at limit");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn under_the_limit_the_run_is_untouched() {
    let dir = fresh("ok");
    let cancel = CancelToken::new();
    let guard = BudgetGuard::with_clock(
        BudgetLimits::default(),
        SpendLog::for_storage(&dir),
        "r3",
        &cancel,
        clock(),
    );
    let pipeline = DevPipeline::new(
        FixtureTicketSource,
        guard.model(Counting(Arc::new(AtomicU64::new(0)))),
        ScriptedCodingAgent::new(),
        FixtureGitInspector,
    );
    let run = pipeline.run_with_cancel(SANDBOX_TICKET_ID, &cancel);
    assert!(run.outcome.is_verified(), "{:?}", run.outcome);
    assert!(guard.breach().is_none());
    assert_eq!(guard.run_requests(), 1);
    let _ = fs::remove_dir_all(&dir);
}
