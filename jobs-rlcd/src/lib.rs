//! jobs-rlcd: C9, the embedded local decision model (the design notes C9 and
//! "Embedded RLCD" kinks). Typed state in, a chosen option and a calibrated
//! probability out, in microseconds, offline, inside the sidecar.
//!
//! **Why a logistic regression and not tract/candle (3 lines).** The ledger
//! gives labelled examples of tiny typed state (stage, attempt, stated
//! confidence, option position), which a linear model separates fine, and
//! kink 7 already names "a small local classifier trained on the ledger" as
//! the fallback. It needs no weights file, no checksum and no ONNX loader,
//! so there is no model file to go missing and the crate adds zero
//! dependencies beyond serde. A heavier runtime is only justified if a
//! decision kind is shown to need it; none is.
//!
//! **What may act.** Only the kinds in [`kinds::ALLOWED_KINDS`]; everything
//! else (posting, Jira/Confluence writes, merging, security tickets,
//! approvals) goes to the popup whatever the model says. **When.** Only when
//! the kind has enough labelled data (derived, [`stats::min_evaluated`]) and
//! the Wilson lower bound of held-out accuracy clears the target. Until then
//! the answer is "not enough data yet" and the popup asks.
//!
//! Gate hookup (not made here; `jobs-pipeline` is not this crate's
//! territory): see `jobs-core/src/rlcd_rpc.rs`'s module doc.

pub mod engine;
pub mod kinds;
pub mod model;
pub mod stats;

#[cfg(test)]
mod fixture;

pub use engine::{
    decide_and_log, AskReason, Config, DecisionRequest, Engine, KindState, KindStatus, ReqOption,
    Verdict,
};
pub use kinds::{
    canonical_kind, ALLOWED_ACTIONS, ALLOWED_KINDS, ASK_ONLY, MAPPED, PO_ASK_ONLY_WHY,
    REVIEW_DISPUTE_FEATURES, REVIEW_DISPUTE_VERDICTS, STORY_ACTION,
};
