//! D5 enforcement. [`BudgetModel`] wraps a `ModelClient` at construction (the
//! same seam jobs-trace's recorder uses), counts requests per run and per UTC
//! day, and on breach trips the run's `CancelToken` and refuses the call. The
//! pipeline then ends `Stopped` at its next checkpoint, exactly as for the
//! kill switch; [`BudgetGuard::breach`] tells the caller it was the budget.
//!
//! A limit of 0 means "no limit". The request that would exceed a limit is
//! never sent: with a limit of N, exactly N requests go out.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use jobs_incident::report::{write_report, Attempt, IncidentReportInput, IncidentStep};
use jobs_incident::{unix_now_secs, EnvironmentFacts, KnownValues, SystemComponent};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use jobs_pipeline::CancelToken;

use crate::spend::{day_usage, SpendLog, SpendRow};

pub const DEFAULT_MAX_REQUESTS_PER_RUN: u64 = 25;
pub const DEFAULT_MAX_REQUESTS_PER_DAY: u64 = 300;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BudgetLimits {
    /// 0 = unlimited.
    pub max_requests_per_run: u64,
    /// 0 = unlimited.
    pub max_requests_per_day: u64,
}

impl Default for BudgetLimits {
    fn default() -> Self {
        Self {
            max_requests_per_run: DEFAULT_MAX_REQUESTS_PER_RUN,
            max_requests_per_day: DEFAULT_MAX_REQUESTS_PER_DAY,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BreachScope {
    Run,
    Day,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Breach {
    pub scope: BreachScope,
    pub limit: u64,
    pub used: u64,
}

impl Breach {
    /// The reason string a run reports when the budget stopped it.
    pub fn reason(&self) -> String {
        let scope = match self.scope {
            BreachScope::Run => "per-run",
            BreachScope::Day => "per-day",
        };
        format!(
            "budget: {scope} limit of {} model requests reached ({} used)",
            self.limit, self.used
        )
    }
}

struct State {
    limits: BudgetLimits,
    log: SpendLog,
    run_id: String,
    cancel: CancelToken,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    run_requests: u64,
    breach: Option<Breach>,
    log_errors: u64,
}

/// One run's budget. Clone freely; all clones share the same counters.
#[derive(Clone)]
pub struct BudgetGuard {
    state: Arc<Mutex<State>>,
}

impl BudgetGuard {
    pub fn new(limits: BudgetLimits, log: SpendLog, run_id: &str, cancel: &CancelToken) -> Self {
        Self::with_clock(limits, log, run_id, cancel, Arc::new(unix_now_secs))
    }

    /// As [`BudgetGuard::new`] with an injected clock, for deterministic tests.
    pub fn with_clock(
        limits: BudgetLimits,
        log: SpendLog,
        run_id: &str,
        cancel: &CancelToken,
        clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        let mut st = State {
            limits,
            log,
            run_id: run_id.to_string(),
            cancel: cancel.clone(),
            clock,
            run_requests: 0,
            breach: None,
            log_errors: 0,
        };
        st.append(SpendRow::run((st.clock)(), run_id));
        Self {
            state: Arc::new(Mutex::new(st)),
        }
    }

    pub fn model<M: ModelClient>(&self, inner: M) -> BudgetModel<M> {
        BudgetModel {
            inner,
            guard: self.clone(),
        }
    }

    /// Set once the budget stopped the run.
    pub fn breach(&self) -> Option<Breach> {
        self.lock().breach.clone()
    }

    pub fn run_requests(&self) -> u64 {
        self.lock().run_requests
    }

    /// Spend-log writes that failed. Non-zero means the day count may be low.
    pub fn log_errors(&self) -> u64 {
        self.lock().log_errors
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("budget mutex poisoned")
    }
}

impl State {
    fn append(&mut self, row: SpendRow) {
        if self.log.append(&row).is_err() {
            self.log_errors += 1;
        }
    }

    fn check(&self) -> Option<Breach> {
        if let Some(b) = &self.breach {
            return Some(b.clone());
        }
        let l = self.limits;
        if l.max_requests_per_run > 0 && self.run_requests >= l.max_requests_per_run {
            return Some(Breach {
                scope: BreachScope::Run,
                limit: l.max_requests_per_run,
                used: self.run_requests,
            });
        }
        if l.max_requests_per_day > 0 {
            let used = day_usage(&self.log, (self.clock)()).requests;
            if used >= l.max_requests_per_day {
                return Some(Breach {
                    scope: BreachScope::Day,
                    limit: l.max_requests_per_day,
                    used,
                });
            }
        }
        None
    }

    fn trip(&mut self, breach: Breach) {
        if self.breach.is_none() {
            let row = SpendRow::breach((self.clock)(), &self.run_id, &breach.reason());
            self.append(row);
            self.breach = Some(breach);
        }
        self.cancel.cancel();
    }
}

pub struct BudgetModel<M> {
    inner: M,
    guard: BudgetGuard,
}

impl<M: ModelClient> ModelClient for BudgetModel<M> {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        {
            let mut st = self.guard.lock();
            if let Some(b) = st.check() {
                let reason = b.reason();
                st.trip(b);
                return Err(ModelClientError(reason));
            }
            st.run_requests += 1;
        }
        let r = self.inner.complete(prompt);
        let in_chars = prompt.chars().count() as u64;
        let (out_chars, ok) = match &r {
            Ok(t) => (t.chars().count() as u64, true),
            Err(_) => (0, false),
        };
        let mut st = self.guard.lock();
        let row = SpendRow::call((st.clock)(), &st.run_id.clone(), in_chars, out_chars, ok);
        st.append(row);
        r
    }
}

/// Write the incident report for a budget stop into `dir`
/// (`<storage>/incident-reports/`). The text carries only the counts and the
/// limit, which are not company data.
pub fn write_breach_report(
    dir: &Path,
    breach: &Breach,
    platform: &str,
    jobs_version: &str,
    now: u64,
) -> std::io::Result<PathBuf> {
    let input = IncidentReportInput {
        timestamp_unix_secs: now,
        system: SystemComponent::JobsPipelineDev,
        mode: None,
        stage: "model".to_string(),
        jobs_version: jobs_version.to_string(),
        platform: platform.to_string(),
        error_kind: "budget_exceeded".to_string(),
        error_chain: vec![breach.reason()],
        attempt: Attempt {
            retries: 0,
            decision_raised: None,
            notes: vec![
                "run stopped by the budget limit (jobs.budget.*), not by the user".to_string(),
            ],
        },
        steps: vec![IncidentStep::new("budget", breach.reason())],
        environment: EnvironmentFacts::new(platform),
        known: KnownValues::default(),
    };
    write_report(dir, &input)
}
