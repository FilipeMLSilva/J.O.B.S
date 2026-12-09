//! jobs-decision: the persisted half of A7's decision stop
//! (the design notes milestone A7). `jobs-pipeline::dev::decision` and
//! `decision_gate` define the pure Decision/Answer/Approval data model and
//! the retry-then-ask policy, entirely free of I/O; this crate is where
//! that data actually gets written to disk once it leaves the pipeline —
//! `jobs-core` is the composition root that wires the two together, the
//! same layering `jobs-record` uses for the record store.
//!
//! Two independent stores, because they answer two different questions:
//!
//! - [`Ledger`]: append-only JSONL, one row per answered decision/approval —
//!   "what was ever asked and answered" (feeds C9's future calibration).
//! - [`PendingStore`]: the *current* set of unanswered stops — "what's
//!   waiting on you right now". Rewritten in place on every change (not
//!   append-only: an answered item leaves the set), and reloaded from disk
//!   on open so a killed sidecar's pending decisions are exactly where they
//!   were (the design notes A7: "Pending decisions are persisted, so they
//!   survive a restart").
//!
//! Ledger rows never carry raw ticket text (the design notes "Kinks ironed
//! out" #18) — that's enforced by what the composition root chooses to put
//! in a [`LedgerRow`]'s `features`/`options`/`why`, not by this crate, which
//! only stores whatever `String`s it's given. `Ledger::append` does apply
//! the same defensive secret redaction jobs-record's store does, as a
//! second line of defence on `why` specifically (the one field a human
//! types freely and could paste something secret-shaped into).

mod ledger;
mod pending;

pub use ledger::{
    Ledger, LedgerError, LedgerOption, LedgerRow, DECIDED_BY_HUMAN, DECIDED_BY_MODEL, MODE_FEATURE,
    OUTCOME_UNDONE,
};
pub use pending::{PendingError, PendingItem, PendingStore};
