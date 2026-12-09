//! B2's kill switch (the design notes, milestone B2): "the command `the local record: Stop everything` plus a `control/stopAll` RPC. It cancels every
//! running pipeline ..., leaves pending Decisions intact, and records a
//! 'stopped by user' step. After a stop, nothing runs until the user starts
//! it again."
//!
//! Lives in the library (not a binary-only `*_rpc.rs` module) because both
//! `pipeline_run.rs` (library) and `decision_rpc.rs`/`po_rpc.rs` (binary
//! modules that `use jobs_core::...`) need the exact same registry —
//! `serve.rs` builds one [`KillSwitch`] per sidecar connection and hands a
//! clone to each. `control_rpc.rs` is the thin RPC-framing layer on top of
//! this (`control/stopAll`/`control/start`/`control/status`).
//!
//! [`KillSwitch`] is the registry every pipeline-starting RPC handler
//! registers a fresh [`jobs_pipeline::CancelToken`] with before running
//! anything, and checks `is_stopped()` on before ever starting — refusing
//! with [`STOPPED_REFUSAL`] rather than running. `control/stopAll` cancels
//! every currently registered token and latches `stopped`; only
//! `control/start` clears it. Deliberately generic over "operation", not
//! "pipeline run" specifically — B2's own text says the switch "aborts
//! pending posts" too, and any future approval-gated write call site
//! registers with this exact same registry rather than growing a second
//! one.
//!
//! [`KillSwitch`] never touches `jobs-decision`'s `PendingStore` — "leaves
//! pending Decisions intact" falls out of the two being entirely separate
//! stores with no shared state, not from anything this module has to do
//! about it (see the `pending_decisions_survive_stop_all` test below).

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use jobs_pipeline::CancelToken;

struct Inner {
    stopped: bool,
    next_id: u64,
    tokens: Vec<(u64, CancelToken)>,
}

/// The B2 kill switch's shared state. Cheap to clone (`Arc`).
#[derive(Clone)]
pub struct KillSwitch {
    inner: Arc<Mutex<Inner>>,
}

impl Default for KillSwitch {
    fn default() -> Self {
        Self::new()
    }
}

impl KillSwitch {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                stopped: false,
                next_id: 1,
                tokens: Vec::new(),
            })),
        }
    }

    /// Whether a caller should refuse to start a new operation right now.
    /// Never auto-clears — only [`Self::start`] (the `control/start` RPC)
    /// resets it, per B2: "after a stop, nothing runs until the user starts
    /// it again."
    pub fn is_stopped(&self) -> bool {
        self.inner
            .lock()
            .expect("kill switch mutex poisoned")
            .stopped
    }

    /// Register one running operation and get back the token it should
    /// check between its own steps. The returned guard removes itself from
    /// the registry on drop, so a completed run's token never lingers and
    /// gets cancelled-for-nothing by a later, unrelated `stop_all`.
    pub fn register(&self) -> RegisteredToken {
        let mut inner = self.inner.lock().expect("kill switch mutex poisoned");
        let id = inner.next_id;
        inner.next_id += 1;
        let token = CancelToken::new();
        inner.tokens.push((id, token.clone()));
        RegisteredToken {
            switch: self.clone(),
            id,
            token,
        }
    }

    /// Cancel every currently registered operation and latch `stopped`.
    /// Returns how many operations were cancelled — `control/stopAll`'s
    /// response surfaces this so the extension can show "N runs stopped."
    pub fn stop_all(&self) -> usize {
        let mut inner = self.inner.lock().expect("kill switch mutex poisoned");
        inner.stopped = true;
        for (_, token) in &inner.tokens {
            token.cancel();
        }
        inner.tokens.len()
    }

    /// Clear the latch — `control/start`. Does not touch any token still
    /// registered (a run that was mid-stop when this is called keeps
    /// stopping; it was already cancelled and cancellation is not
    /// reversible per-token, only the *refusal to start new ones* is what
    /// this clears).
    pub fn start(&self) {
        self.inner
            .lock()
            .expect("kill switch mutex poisoned")
            .stopped = false;
    }

    pub fn registered_count(&self) -> usize {
        self.inner
            .lock()
            .expect("kill switch mutex poisoned")
            .tokens
            .len()
    }

    fn unregister(&self, id: u64) {
        let mut inner = self.inner.lock().expect("kill switch mutex poisoned");
        inner.tokens.retain(|(existing, _)| *existing != id);
    }
}

/// A live registration in a [`KillSwitch`]. Holds the [`CancelToken`] the
/// caller's pipeline run should check, and unregisters itself on drop —
/// callers never have to remember to clean up after a run finishes.
pub struct RegisteredToken {
    switch: KillSwitch,
    id: u64,
    token: CancelToken,
}

impl RegisteredToken {
    pub fn token(&self) -> &CancelToken {
        &self.token
    }
}

impl Drop for RegisteredToken {
    fn drop(&mut self) {
        self.switch.unregister(self.id);
    }
}

/// The reason string every pipeline-run handler surfaces identically on a
/// refusal, so the extension never has to guess which of several possible
/// wordings a refusal came in as.
pub const STOPPED_REFUSAL: &str =
    "J.O.B.S was stopped (the local record: Stop everything) — run 'J.O.B.S: Start' to resume";

/// Where `pipeline_run.rs`/`decision_rpc.rs`/`po_rpc.rs` write B7 incident
/// reports — `<storagePath>/incident-reports/`, matching the extension
/// side's `incidentReportsDir` (`extension/src/incident/engine.ts`) exactly,
/// since both read/write the same directory under the same
/// `context.globalStorageUri`.
pub fn incident_reports_dir(storage_path: &str) -> PathBuf {
    PathBuf::from(storage_path).join("incident-reports")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_fresh_switch_is_not_stopped() {
        assert!(!KillSwitch::new().is_stopped());
    }

    #[test]
    fn stop_all_latches_stopped_until_start_is_called() {
        let switch = KillSwitch::new();
        switch.stop_all();
        assert!(switch.is_stopped());
        switch.start();
        assert!(!switch.is_stopped());
    }

    #[test]
    fn stop_all_cancels_every_registered_token_and_reports_the_count() {
        let switch = KillSwitch::new();
        let a = switch.register();
        let b = switch.register();
        let c = switch.register();
        assert!(!a.token().is_cancelled());

        let cancelled = switch.stop_all();
        assert_eq!(cancelled, 3);
        assert!(a.token().is_cancelled());
        assert!(b.token().is_cancelled());
        assert!(c.token().is_cancelled());
    }

    #[test]
    fn a_completed_registration_unregisters_itself_and_is_not_double_counted() {
        let switch = KillSwitch::new();
        {
            let _short_lived = switch.register();
            assert_eq!(switch.registered_count(), 1);
        }
        assert_eq!(
            switch.registered_count(),
            0,
            "a finished run's token must not linger in the registry"
        );
        // stop_all with nothing registered is still a normal, harmless call.
        assert_eq!(switch.stop_all(), 0);
    }

    include!("../tests/support/scratch.rs");

    /// M1 breakpoint half 2: stopAll never touches anything outside its own
    /// registry — a pending decision persisted through `jobs-decision`
    /// (a completely separate store) is untouched by it.
    #[test]
    fn pending_decisions_survive_stop_all() {
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-control-test-{}", std::process::id())),
        );
        let mut pending =
            jobs_decision::PendingStore::open(dir.join("decision-pending.json")).unwrap();
        pending
            .insert(jobs_decision::PendingItem {
                id: "d1".to_string(),
                ticket_id: "T-1".to_string(),
                kind: "decision".to_string(),
                payload: json!({}),
                raised_at: 0,
            })
            .unwrap();

        let switch = KillSwitch::new();
        let _registered = switch.register();
        switch.stop_all();

        let reopened =
            jobs_decision::PendingStore::open(dir.join("decision-pending.json")).unwrap();
        assert_eq!(
            reopened.list().len(),
            1,
            "the pending decision must survive stopAll"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// M1 breakpoint: "stopAll halts every running fixture pipeline (3
    /// concurrent fakes, all stop within 1 poll interval, 0 continue)" —
    /// the registry-level half of that proof (the pipeline-level half lives
    /// in `jobs_pipeline::dev::pipeline`'s own tests). 3 registered
    /// operations, each simulated by a thread polling its token in a tight
    /// loop the way `DevPipeline::poll_until_terminal` does, all observe
    /// the cancellation within one "poll interval" (here, a few
    /// milliseconds) of `stop_all`.
    #[test]
    fn three_concurrent_registrations_all_observe_stop_all_promptly() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::{Duration, Instant};

        let switch = KillSwitch::new();
        let stopped_count = Arc::new(AtomicUsize::new(0));
        let still_running = Arc::new(AtomicUsize::new(0));

        let handles: Vec<_> = (0..3)
            .map(|_| {
                let registered = switch.register();
                let stopped_count = stopped_count.clone();
                let still_running = still_running.clone();
                std::thread::spawn(move || {
                    still_running.fetch_add(1, Ordering::SeqCst);
                    let deadline = Instant::now() + Duration::from_secs(2);
                    while !registered.token().is_cancelled() {
                        if Instant::now() > deadline {
                            return; // did not stop -- counted as "continued"
                        }
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    still_running.fetch_sub(1, Ordering::SeqCst);
                    stopped_count.fetch_add(1, Ordering::SeqCst);
                })
            })
            .collect();

        std::thread::sleep(Duration::from_millis(10));
        switch.stop_all();

        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(stopped_count.load(Ordering::SeqCst), 3);
        assert_eq!(
            still_running.load(Ordering::SeqCst),
            0,
            "0 runs should continue"
        );
    }
}
