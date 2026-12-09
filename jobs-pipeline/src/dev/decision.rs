//! A7's decision/approval data model (the design notes milestone A7, "Kinks
//! ironed out" #13-14): a Decision offers exactly 3 proposed options — each
//! with a confidence, the recommended one first — plus an implicit "Other"
//! free-text answer every Decision carries regardless of its content, and an
//! optional "why" on the answer. An Approval is the same popup's other
//! shape: Approve / Edit first / Reject / Other (kink #13: "One popup for
//! everything, including approvals").
//!
//! Pure data — no fs, no bridge, no `vscode` — so it serialises straight
//! over the JSON-RPC bridge (jobs-core wires that) and is exactly what
//! `jobs-decision`'s `Ledger`/`PendingStore` persist. This module never
//! touches storage itself: jobs-pipeline stays as free of the network, a
//! subprocess and the filesystem as every other module in `dev`
//! (`dev::pipeline`'s own doc comment states that invariant; this module
//! keeps it).
//!
//! `Decision.options` is a fixed-size `[DecisionOption; 3]`, not a `Vec` —
//! "every Decision has 3 options" is enforced by the type itself, not by a
//! caller remembering to check a length. "Plus Other" is likewise
//! structural: [`Answer::Other`] exists on every `Decision` regardless of
//! its `options`, so a Decision can never be built in a shape that lacks it.

use serde::{Deserialize, Serialize};
use std::fmt;

/// What *kind* of stop a Decision is. This is the fix for the B1 defect
/// where `resume()` only had the chosen option's raw 1-based index to go
/// on: after a restart nothing in memory says which Decision an index-1
/// answer was ever meant for, so a shared "option 1" position silently
/// meant different things for different decisions (for one kind it retried
/// the pipeline, for another it was reordered to mean something else — see
/// `decision_gate`'s module doc). `kind` is persisted on the `Decision`
/// itself (and therefore in the pending store's JSON payload and the
/// ledger row) so a freshly restarted process can always tell what it's
/// answering, without relying on option position or in-process memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionKind {
    /// The same pipeline stage failed twice in a row.
    BreakpointFailedTwice,
    /// B1's pre-PR secret scan found something probable-secret-shaped in
    /// the diff.
    SecretInDiff,
    /// B1's sensitive-ticket scan matched a security/PII/auth keyword —
    /// the ticket was never sent to the coding agent.
    SensitiveTicket,
    /// C11: untracked work on a branch is being promoted into the ticket
    /// pipeline and J.O.B.S needs to know which ticket it belongs to.
    AdHocPromotion,
    /// C2: a drafted PR review is waiting for approval before it is posted.
    ReviewPost,
    /// C6: a drafted Jira worklog entry is waiting for approval before it is
    /// posted. Its own kind so the ledger (audit, C9 calibration) never
    /// counts a worklog as a PR review.
    WorklogPost,
    /// C4: the ticket names a repo that is not in `jobs.routing.repos`. The
    /// proposed agent and skill files are written only after approval.
    UnroutedRepo,
    /// F5: deterministic routing tied between two or more repos; the options
    /// are the tied repos (C9 learns this as `route_ambiguous`).
    RouteAmbiguous,
    /// J1: the host has no `copilot` assignable actor, so the hosted coding
    /// agent cannot run. The way forward is the local developer agent.
    NoCodingAgent,
}

/// What resuming a Decision with a given option actually *does* — the
/// other half of the B1 fix. `resume()` dispatches on this, persisted per
/// option, rather than on the option's array index, so which action index
/// 1 maps to can never silently change out from under a stored Decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionAction {
    /// Re-invokes the real pipeline — the *only* action that reaches the
    /// coding agent (`CodingAgent::assign`), directly or by retry.
    RetryPipeline,
    /// Hands the step to the human; the pipeline is never touched.
    TakeOver,
    /// Parks the ticket for write-up; the pipeline is never touched.
    Park,
    /// `SensitiveTicket`-only: the human asserts this wasn't actually a
    /// sensitive ticket. Requires a "why" (checked in `resume`) and never
    /// runs the pipeline itself — the human has to start the run again
    /// explicitly afterwards.
    ReclassifyNotSensitive,
    /// `AdHocPromotion`-only (2026-10-27): J.O.B.S searches Jira for existing
    /// tickets this work may belong to (keys in the branch and commits, then a
    /// text search) and the person picks one. Never runs the pipeline from
    /// `resume`.
    SuggestExistingTicket,
    /// `AdHocPromotion`-only: the work belongs to a ticket that already
    /// exists; the extension asks for its key next. Never runs the pipeline
    /// from `resume` (the extension starts the ad-hoc run itself).
    LinkExistingTicket,
    /// `AdHocPromotion`-only: a new ticket is created in Jira for this work.
    /// J.O.B.S drafts it and creates it through the PO hand-off
    /// (the one PO-mode write, switched for it and back); the person's choice
    /// of this option is the approval. Was: the human created it by hand.
    CreateTicketInJira,
    /// `AdHocPromotion`-only: carry on under the placeholder `TASK-0000`;
    /// the run is flagged unfinished until it is re-keyed.
    ContinueAsPlaceholder,
    /// `ReviewPost`-only: post the drafted review as a comment. This is the
    /// only approval event that authorises a post (`review::approval`).
    PostReview,
    /// `ReviewPost`-only: keep the draft, post nothing.
    HoldReview,
    /// `ReviewPost`-only: throw the draft away, post nothing.
    DiscardReview,
    /// `WorklogPost`-only: post the drafted worklog entry to Jira. The only
    /// approval event that authorises a worklog post.
    PostWorklog,
    /// `WorklogPost`-only: keep the draft, log nothing.
    HoldWorklog,
    /// `WorklogPost`-only: throw the draft away, log nothing.
    DiscardWorklog,
    /// `UnroutedRepo`-only: write the proposed agent and skill files.
    WriteRepoProposal,
    /// `RouteAmbiguous`-only: the option's label *is* the repo the human (or
    /// C9) picked. `resume` never runs the pipeline; the choice is read from
    /// the ledger by the next live run, which routes the ticket to that repo.
    RouteToRepo,
    /// `NoCodingAgent`-only: the extension starts the local developer agent for
    /// the ticket (it writes on the ticket branch, then asks before it commits).
    /// Never reaches the coding agent and never runs the pipeline from `resume`.
    UseLocalDeveloper,
}

impl DecisionAction {
    /// True only for the one action that ever reaches the coding agent.
    /// `resume`'s second B1 enforcement point calls this on whatever action
    /// a `SensitiveTicket` decision resolves to, even one read back off
    /// disk, so a corrupted or forged persisted action can't reach the
    /// agent either.
    pub fn reaches_coding_agent(self) -> bool {
        matches!(self, DecisionAction::RetryPipeline)
    }
}

/// One of a Decision's 3 proposed options.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionOption {
    pub label: String,
    /// 0.0-1.0, not a percentage string, so a caller can sort or threshold
    /// it without parsing (this is also the shape C9's calibration reads).
    pub confidence: f64,
    pub recommended: bool,
    /// What choosing this option actually does — see [`DecisionAction`].
    pub action: DecisionAction,
}

impl DecisionOption {
    pub fn new(
        label: impl Into<String>,
        confidence: f64,
        recommended: bool,
        action: DecisionAction,
    ) -> Self {
        Self {
            label: label.into(),
            confidence,
            recommended,
            action,
        }
    }
}

/// A decision stop: the question, the context it rests on, exactly 3
/// proposed options plus the implicit Other, and an optional "why" filled in
/// once answered (never at construction — a Decision is always raised
/// without one).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Decision {
    pub id: String,
    /// Which ticket this stop belongs to — the per-ticket ledger's grouping
    /// key (the design notes A7: "written to the per-ticket ledger").
    pub ticket_id: String,
    /// What kind of stop this is — see [`DecisionKind`]. Persisted so
    /// `resume` can act correctly after a restart; see the type's own doc.
    pub kind: DecisionKind,
    pub question: String,
    pub context: String,
    pub options: [DecisionOption; 3],
    /// Typed run metadata for the ledger and C9 (never ticket text): the
    /// pipeline stage that failed and the attempt it failed on. Only set by
    /// the breakpoint builder; absent elsewhere and on older stored payloads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
}

/// `Decision::build` refused to build a `SensitiveTicket` decision that
/// offers an agent-reaching option — B2/B7's "a sidecar must never crash on
/// bad input" rule applied to the one invariant `Decision` itself enforces.
/// This used to be an `assert!` that panicked the whole sidecar process; it
/// is now a plain `Err` a caller can log, turn into an incident report, or
/// (for the one caller that could ever actually trigger it, a future
/// dynamically-built `SensitiveTicket` decision) surface as a normal
/// failure instead of taking the connection down.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionBuildError {
    pub id: String,
    pub message: String,
}

impl fmt::Display for DecisionBuildError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Decision::build refused '{}': {}", self.id, self.message)
    }
}

impl std::error::Error for DecisionBuildError {}

impl Decision {
    /// Build a Decision, refusing (rather than panicking) if it violates the
    /// one B1 invariant that must hold at construction time: a
    /// `SensitiveTicket` decision may never offer an option that reaches the
    /// coding agent. This is B1's *first* enforcement point (`resume`'s
    /// refusal, even against a forged persisted action, is the second) — a
    /// future edit to a `SensitiveTicket` builder that reintroduces
    /// `RetryPipeline` gets `Err` back immediately here, rather than either
    /// shipping quietly or crashing the sidecar.
    pub fn build(
        id: String,
        ticket_id: String,
        kind: DecisionKind,
        question: String,
        context: String,
        options: [DecisionOption; 3],
    ) -> Result<Self, DecisionBuildError> {
        let decision = Decision {
            id,
            ticket_id,
            kind,
            question,
            context,
            options,
            stage: None,
            attempt: None,
        };
        if decision.kind == DecisionKind::SensitiveTicket
            && !decision.no_option_reaches_the_coding_agent()
        {
            return Err(DecisionBuildError {
                id: decision.id,
                message: format!(
                    "a SensitiveTicket Decision must never offer an option whose action \
                     reaches the coding agent, got {:?}",
                    decision
                        .options
                        .iter()
                        .map(|o| o.action)
                        .collect::<Vec<_>>()
                ),
            });
        }
        Ok(decision)
    }

    /// Attach the typed run metadata C9 learns from (see the `stage` field).
    pub fn with_run_context(mut self, stage: impl Into<String>, attempt: u32) -> Self {
        self.stage = Some(stage.into());
        self.attempt = Some(attempt);
        self
    }

    /// True exactly one option is marked recommended — the invariant A7's
    /// breakpoint checks ("every stop has 3 options + Other"), stated as
    /// code rather than only as a doc comment.
    pub fn has_exactly_one_recommended(&self) -> bool {
        self.options.iter().filter(|o| o.recommended).count() == 1
    }

    /// True if no option's action would reach the coding agent — the B1
    /// invariant a `SensitiveTicket` decision must uphold. Meaningful to
    /// call on any Decision; only enforced (in `build` and in `resume`) for
    /// `SensitiveTicket` ones.
    pub fn no_option_reaches_the_coding_agent(&self) -> bool {
        self.options
            .iter()
            .all(|o| !o.action.reaches_coding_agent())
    }
}

/// How a Decision was answered. `why` is optional on every variant (an
/// optional "why" field on any choice, per the plan). `Chosen.option` is
/// 1-based (matching the popup's keyboard picker: keys 1-3 pick an option,
/// 4/"other" picks [`Answer::Other`]) and is expected to be 1, 2 or 3 — a
/// caller building one from a raw index should validate that range itself;
/// this type doesn't restrict it further so a malformed answer is a clear
/// "unrecognised option" at resume time instead of a type that can't
/// represent an out-of-range key press for logging.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Answer {
    Chosen { option: u8, why: Option<String> },
    Other { text: String, why: Option<String> },
}

impl Answer {
    pub fn why(&self) -> Option<&str> {
        match self {
            Answer::Chosen { why, .. } => why.as_deref(),
            Answer::Other { why, .. } => why.as_deref(),
        }
    }

    /// A short label for the ledger's `choice` column: "option:<n>" or
    /// "other".
    pub fn choice_label(&self) -> String {
        match self {
            Answer::Chosen { option, .. } => format!("option:{option}"),
            Answer::Other { .. } => "other".to_string(),
        }
    }
}

/// An approval stop: post a review, open a PR, write to Jira/Confluence —
/// anything B1's runtime guard gates on a yes. Not wired into any pipeline
/// path yet (nothing in `dev` posts or writes anywhere as of A6/A7); this
/// type exists now so the popup (M2) and the ledger (M1) can render and
/// record both shapes through one model, per kink #13, ahead of B1 actually
/// raising one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Approval {
    pub id: String,
    pub ticket_id: String,
    pub question: String,
    pub context: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ApprovalChoice {
    Approve { why: Option<String> },
    EditFirst { why: Option<String> },
    Reject { why: Option<String> },
    Other { text: String, why: Option<String> },
}

impl ApprovalChoice {
    pub fn why(&self) -> Option<&str> {
        match self {
            ApprovalChoice::Approve { why }
            | ApprovalChoice::EditFirst { why }
            | ApprovalChoice::Reject { why } => why.as_deref(),
            ApprovalChoice::Other { why, .. } => why.as_deref(),
        }
    }

    pub fn choice_label(&self) -> &'static str {
        match self {
            ApprovalChoice::Approve { .. } => "approve",
            ApprovalChoice::EditFirst { .. } => "edit_first",
            ApprovalChoice::Reject { .. } => "reject",
            ApprovalChoice::Other { .. } => "other",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decision() -> Decision {
        Decision {
            id: "T-1:poll:1".to_string(),
            ticket_id: "T-1".to_string(),
            kind: DecisionKind::BreakpointFailedTwice,
            question: "T-1 keeps failing at poll. What next?".to_string(),
            context: "agent reported failure twice".to_string(),
            options: [
                DecisionOption::new("Retry once more", 0.71, true, DecisionAction::RetryPipeline),
                DecisionOption::new("Take over yourself", 0.18, false, DecisionAction::TakeOver),
                DecisionOption::new("Park the ticket", 0.11, false, DecisionAction::Park),
            ],
            stage: None,
            attempt: None,
        }
    }

    /// B2/B7: `Decision::build` returns `Err` rather than panicking on a
    /// `SensitiveTicket` decision that offers `RetryPipeline` — the
    /// invariant is unchanged, only how it's reported is.
    #[test]
    fn build_refuses_a_sensitive_ticket_decision_that_offers_retry_pipeline() {
        let result = Decision::build(
            "T-SEC:sensitive-ticket".to_string(),
            "T-SEC".to_string(),
            DecisionKind::SensitiveTicket,
            "q".to_string(),
            "c".to_string(),
            [
                DecisionOption::new("proceed", 0.2, false, DecisionAction::RetryPipeline),
                DecisionOption::new("take over", 0.55, true, DecisionAction::TakeOver),
                DecisionOption::new("park", 0.25, false, DecisionAction::Park),
            ],
        );
        match result {
            Err(err) => {
                assert_eq!(err.id, "T-SEC:sensitive-ticket");
                assert!(err.message.contains("SensitiveTicket"));
            }
            Ok(d) => panic!(
                "Decision::build should refuse a SensitiveTicket decision that offers \
                 RetryPipeline, got Ok({d:?})"
            ),
        }
    }

    #[test]
    fn build_allows_a_non_sensitive_decision_to_offer_retry_pipeline() {
        // Sanity check: the guard in `build` is specific to
        // `SensitiveTicket`, not a blanket ban on `RetryPipeline` anywhere.
        let d = Decision::build(
            "T-1:poll:1".to_string(),
            "T-1".to_string(),
            DecisionKind::BreakpointFailedTwice,
            "q".to_string(),
            "c".to_string(),
            [
                DecisionOption::new("retry", 0.71, true, DecisionAction::RetryPipeline),
                DecisionOption::new("take over", 0.18, false, DecisionAction::TakeOver),
                DecisionOption::new("park", 0.11, false, DecisionAction::Park),
            ],
        )
        .expect("a non-SensitiveTicket decision must never be refused");
        assert!(!d.no_option_reaches_the_coding_agent());
    }

    #[test]
    fn exactly_one_option_is_recommended() {
        assert!(decision().has_exactly_one_recommended());
    }

    #[test]
    fn a_decision_with_no_recommended_option_fails_the_invariant() {
        let mut d = decision();
        d.options[0].recommended = false;
        assert!(!d.has_exactly_one_recommended());
    }

    #[test]
    fn a_decision_with_two_recommended_options_fails_the_invariant() {
        let mut d = decision();
        d.options[1].recommended = true;
        assert!(!d.has_exactly_one_recommended());
    }

    #[test]
    fn answer_choice_labels_are_stable_strings() {
        assert_eq!(
            Answer::Chosen {
                option: 1,
                why: None
            }
            .choice_label(),
            "option:1"
        );
        assert_eq!(
            Answer::Other {
                text: "do X".to_string(),
                why: None
            }
            .choice_label(),
            "other"
        );
    }

    #[test]
    fn answer_why_reads_through_either_variant() {
        let a = Answer::Chosen {
            option: 2,
            why: Some("gut feel".to_string()),
        };
        assert_eq!(a.why(), Some("gut feel"));
        let b = Answer::Other {
            text: "do Y".to_string(),
            why: None,
        };
        assert_eq!(b.why(), None);
    }

    #[test]
    fn decision_round_trips_through_json() {
        let d = decision();
        let json = serde_json::to_string(&d).unwrap();
        let back: Decision = serde_json::from_str(&json).unwrap();
        assert_eq!(back, d);
    }

    #[test]
    fn approval_choice_labels_cover_every_variant() {
        assert_eq!(
            ApprovalChoice::Approve { why: None }.choice_label(),
            "approve"
        );
        assert_eq!(
            ApprovalChoice::EditFirst { why: None }.choice_label(),
            "edit_first"
        );
        assert_eq!(
            ApprovalChoice::Reject { why: None }.choice_label(),
            "reject"
        );
        assert_eq!(
            ApprovalChoice::Other {
                text: "x".to_string(),
                why: None
            }
            .choice_label(),
            "other"
        );
    }
}
