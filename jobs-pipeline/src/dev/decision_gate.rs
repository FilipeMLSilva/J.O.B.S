//! Wires A7's decision stop onto Dev mode's pipeline (the design notes
//! milestone A7): "The pipeline raises a Decision when a breakpoint fails
//! twice (wire this into the dev pipeline's Failed path) and pauses; an
//! answer resumes it." `DevPipeline::run` itself is untouched — A6's own
//! contract, its tests and the `pipeline/run` RPC handler all stay exactly
//! as they were. `DecisionGate` wraps a `DevPipeline` with the retry-then-
//! ask policy instead of changing what it wraps.
//!
//! `DecisionGate` stays exactly as fs/network/subprocess-free as
//! `DevPipeline`: it returns a [`Decision`] value when it wants a human and
//! takes the human's [`Answer`] back in on `resume`. Persisting the pending
//! decision and appending the ledger row is jobs-core's job (via
//! `jobs-decision`), not this crate's — same layering as everywhere else in
//! `dev` (injected traits, no I/O of its own).
//!
//! **Resume is answer-driven, not fixture-driven.** `resume`'s meaningful
//! branches (retry / take over / park / reclassify) and its `Other` branch
//! are all pure functions of the persisted `Decision` and the `Answer` it's
//! given; only the retry branch re-invokes the pipeline at all. That is
//! deliberate: after a real restart nothing about a coding agent's *actual*
//! state lives only in this process's memory (jobs-core reconnects to the
//! real MCP/`gh` state, which remembers itself independently), so "resume
//! correctly" has to mean "produce the outcome the persisted Decision + the
//! human's Answer determine", not "hope an in-process mock still remembers
//! its counter" — see `jobs-core`'s decision-answer integration test for the
//! actual kill/restart breakpoint.
//!
//! **Resume acts on the chosen option's persisted `action`, never on its
//! raw index.** This is a fix for a real defect: `resume` used to switch on
//! `Answer::Chosen { option, .. }`'s bare 1-based index, so "option 1"
//! always meant "re-invoke the pipeline" for *every* kind of Decision —
//! including the sensitive-ticket stop, where option 1 was deliberately
//! reordered to be the explicit override (see `build_sensitive_ticket_decision`'s
//! own doc, kept for the historical record). After a restart nothing
//! remembers which *kind* of Decision a bare index was raised for, so a
//! future Decision kind that happens to want a different option-1 meaning
//! would have silently sent a security/PII/auth ticket to the coding agent
//! the moment a human picked the top, recommended-looking choice. `resume`
//! now takes the full persisted `Decision` (reloaded from the pending store
//! after a restart, exactly as `jobs-core`'s `decision_rpc::handle_answer`
//! already does) and dispatches on `decision.options[option - 1].action`
//! instead — see [`super::decision::DecisionAction`]. A `SensitiveTicket`
//! decision is additionally refused a second time here if its resolved
//! action would reach the coding agent, even if that action were forged or
//! corrupted on disk — belt and braces on top of `Decision::build`'s own
//! construction-time assertion.

use super::coding_agent::{is_no_coding_agent, CodingAgent};
use super::decision::{Answer, Decision, DecisionAction, DecisionKind, DecisionOption};
use super::git_inspector::GitInspector;
use super::pipeline::{DevPipeline, PipelineOutcome};
use super::stage::{DevStage, StepRecord};
use super::ticket::{Ticket, TicketSource};
use crate::cancel::CancelToken;
use crate::model_client::ModelClient;

/// What one `DecisionGate::run` produced.
#[derive(Debug, Clone, PartialEq)]
pub enum GateOutcome {
    /// The pipeline reached a terminal outcome without needing a human —
    /// either the first attempt already succeeded/flagged, or a retried
    /// attempt failed at a *different* stage than the first (so blindly
    /// asking about the first stage would be asking about the wrong
    /// thing).
    Resolved(PipelineOutcome),
    /// The same stage failed twice in a row: a breakpoint failing twice.
    /// The run is paused; the caller persists `Decision` and later calls
    /// `resume` once a human answers.
    AwaitingDecision(Decision),
}

/// A gate run with its evidence: what happened, the step records of every
/// pipeline attempt, and the ticket the gate fetched (when it could), so a
/// caller writing an incident report knows which repo/org to redact.
#[derive(Debug, Clone, PartialEq)]
pub struct GateRun {
    pub outcome: GateOutcome,
    pub steps: Vec<StepRecord>,
    pub ticket: Option<Ticket>,
}

pub struct DecisionGate<T, M, C, G> {
    pipeline: DevPipeline<T, M, C, G>,
}

impl<T, M, C, G> DecisionGate<T, M, C, G>
where
    T: TicketSource,
    M: ModelClient,
    C: CodingAgent,
    G: GitInspector,
{
    pub fn new(pipeline: DevPipeline<T, M, C, G>) -> Self {
        Self { pipeline }
    }

    /// Run `ticket_id`, retrying once automatically on failure. If the
    /// second attempt fails at the same stage as the first, raise a
    /// Decision instead of returning `Failed` a second time.
    ///
    /// One check happens before the retry logic, a B1 requirement:
    /// - **A secret-blocked diff escalates on the first occurrence, not
    ///   the second.** Retrying the same agent is unlikely to produce a
    ///   diff without the secret in it, so this doesn't wait for the same
    ///   failure twice the way an ordinary `Failed` stage does.
    ///
    pub fn run(&self, ticket_id: &str) -> GateOutcome {
        self.run_with_cancel(ticket_id, &CancelToken::new())
    }

    /// [`Self::run`] with B2's kill switch threaded through both attempts:
    /// once `cancel` fires, the in-flight attempt stops at its next
    /// checkpoint and the gate resolves to `Stopped` rather than retrying
    /// or raising a Decision (a user stop is not a breakpoint failing).
    pub fn run_with_cancel(&self, ticket_id: &str, cancel: &CancelToken) -> GateOutcome {
        self.run_recorded(ticket_id, cancel).outcome
    }

    /// [`Self::run_with_cancel`] plus the per-step records of every pipeline
    /// attempt it made (first attempt's steps, then the retry's), the same
    /// `StepRecord`s the sandbox path gets from `DevPipeline::run` — so a
    /// live run's incident report can carry its step trail.
    pub fn run_recorded(&self, ticket_id: &str, cancel: &CancelToken) -> GateRun {
        let ticket = self.pipeline.fetch_ticket(ticket_id).ok();
        let mut run = self.attempts(ticket_id, cancel);
        run.ticket = ticket;
        run
    }

    fn attempts(&self, ticket_id: &str, cancel: &CancelToken) -> GateRun {
        let done = |outcome, steps| GateRun {
            outcome,
            steps,
            ticket: None,
        };

        let first = self.pipeline.run_with_cancel(ticket_id, cancel);
        if let PipelineOutcome::SecretBlocked { secret_labels, .. } = &first.outcome {
            return done(
                GateOutcome::AwaitingDecision(build_secret_decision(ticket_id, secret_labels)),
                first.steps,
            );
        }
        let PipelineOutcome::Failed {
            stage: first_stage, ..
        } = &first.outcome
        else {
            return done(GateOutcome::Resolved(first.outcome), first.steps);
        };
        let first_stage = *first_stage;
        // J1: a host with no `copilot` actor answers the same way twice, so the
        // run goes straight to the decision that offers the local developer agent.
        if let PipelineOutcome::Failed {
            stage: DevStage::Assign,
            reason,
        } = &first.outcome
        {
            if is_no_coding_agent(reason) {
                return done(
                    GateOutcome::AwaitingDecision(build_no_coding_agent_decision(
                        ticket_id, reason,
                    )),
                    first.steps,
                );
            }
        }

        // J13/J14: the model answered with nothing, three times over (the shell already retried). Running the whole
        // pipeline again is not a fresh chance, it is more blank calls, and the person has to read the cause.
        if let PipelineOutcome::Failed {
            stage: DevStage::Refine,
            reason,
        } = &first.outcome
        {
            if reason.contains(super::refine::NO_OUTPUT_MARK) {
                return done(GateOutcome::Resolved(first.outcome), first.steps);
            }
        }

        let second = self.pipeline.run_with_cancel(ticket_id, cancel);
        let mut steps = first.steps;
        steps.extend(second.steps);
        if let PipelineOutcome::SecretBlocked { secret_labels, .. } = &second.outcome {
            return done(
                GateOutcome::AwaitingDecision(build_secret_decision(ticket_id, secret_labels)),
                steps,
            );
        }
        match &second.outcome {
            PipelineOutcome::Failed {
                stage: second_stage,
                reason: second_reason,
            } if *second_stage == first_stage => {
                let decision = build_decision(ticket_id, *second_stage, second_reason);
                done(GateOutcome::AwaitingDecision(decision), steps)
            }
            _ => done(GateOutcome::Resolved(second.outcome), steps),
        }
    }

    /// Resume `decision` (the exact persisted Decision it was raised as —
    /// reloaded from the pending store after a restart, never reconstructed
    /// from scratch) with the human's `answer`. See the module doc for why
    /// this dispatches on the chosen option's persisted `action` rather
    /// than its raw index, and why only the retry branch touches
    /// `self.pipeline` at all.
    pub fn resume(&self, decision: &Decision, answer: &Answer) -> PipelineOutcome {
        let chosen_label: String;
        let action = match answer {
            Answer::Chosen { option, .. } => {
                let idx = usize::from(*option);
                match idx
                    .checked_sub(1)
                    .and_then(|zero_based| decision.options.get(zero_based))
                {
                    Some(opt) => {
                        chosen_label = opt.label.clone();
                        opt.action
                    }
                    None => {
                        return PipelineOutcome::Failed {
                            stage: DevStage::Failed,
                            reason: format!("unrecognised decision option {option}"),
                        }
                    }
                }
            }
            Answer::Other { text, .. } => {
                return PipelineOutcome::Failed {
                    stage: DevStage::Failed,
                    reason: text.clone(),
                }
            }
        };

        // B1's second enforcement point (the first is `Decision::build`'s
        // construction-time assertion): refuse to act on an action that
        // would reach the coding agent for a sensitive ticket, even if
        // `action` came from a forged or corrupted persisted payload rather
        // than from a Decision this process actually built.
        if decision.kind == DecisionKind::SensitiveTicket && action.reaches_coding_agent() {
            return PipelineOutcome::Failed {
                stage: DevStage::Failed,
                reason: format!(
                    "refused: {action:?} would route sensitive ticket '{}' to the coding \
                     agent -- B1 forbids this regardless of what was persisted",
                    decision.ticket_id
                ),
            };
        }

        match action {
            DecisionAction::RetryPipeline => self.pipeline.run(&decision.ticket_id).outcome,
            // F5: the choice is carried by the ledger row; the next live run
            // routes the ticket to `chosen_label`.
            DecisionAction::RouteToRepo => PipelineOutcome::Failed {
                stage: DevStage::Failed,
                reason: format!(
                    "route answered: run the ticket again to route it to {chosen_label}"
                ),
            },
            // J1: the extension starts the local developer agent; nothing here runs.
            DecisionAction::UseLocalDeveloper => PipelineOutcome::Failed {
                stage: DevStage::Failed,
                reason: "local developer agent chosen: it writes on the ticket branch and asks before it commits"
                    .to_string(),
            },
            DecisionAction::TakeOver => handed_over(),
            DecisionAction::Park => parked(),
            DecisionAction::ReclassifyNotSensitive => reclassified(answer),
            DecisionAction::SuggestExistingTicket => {
                promotion_answered("pick one of the existing tickets J.O.B.S suggests")
            }
            DecisionAction::LinkExistingTicket => promotion_answered("link an existing ticket"),
            DecisionAction::CreateTicketInJira => {
                promotion_answered("J.O.B.S creates a new ticket in Jira for this work")
            }
            DecisionAction::ContinueAsPlaceholder => {
                promotion_answered("continue as TASK-0000 (unfinished until re-keyed)")
            }
            // C2: answering a review draft never posts from here; the
            // extension asks `review/authorized`, which reads the ledger.
            DecisionAction::PostReview => review_answered("post the review as a comment"),
            DecisionAction::HoldReview => review_answered("hold the review, post nothing"),
            DecisionAction::DiscardReview => review_answered("discard the review, post nothing"),
            // C6: same shape for a worklog draft; `standup/authorized` reads the ledger.
            DecisionAction::PostWorklog => worklog_answered("log the time in Jira"),
            DecisionAction::HoldWorklog => worklog_answered("hold the entry, log nothing"),
            DecisionAction::DiscardWorklog => worklog_answered("discard the entry, log nothing"),
            // C4: files are written by `route/applyProposal`, which reads the ledger.
            DecisionAction::WriteRepoProposal => PipelineOutcome::Failed {
                stage: DevStage::Failed,
                reason: "repo proposal answered: write the proposed agent and skill files"
                    .to_string(),
            },
        }
    }
}

/// C11: an `AdHocPromotion` answer never runs the pipeline from `resume`;
/// the extension reads the chosen action and starts the ad-hoc run itself
/// once it has a key. Recorded the same way take-over and park are.
fn promotion_answered(what: &str) -> PipelineOutcome {
    PipelineOutcome::Failed {
        stage: DevStage::Failed,
        reason: format!("promotion answered: {what}"),
    }
}

/// C2: a `ReviewPost` answer is recorded, never acted on, by `resume`.
fn review_answered(what: &str) -> PipelineOutcome {
    PipelineOutcome::Failed {
        stage: DevStage::Failed,
        reason: format!("review answered: {what}"),
    }
}

/// C6: a `WorklogPost` answer is recorded, never acted on, by `resume`.
fn worklog_answered(what: &str) -> PipelineOutcome {
    PipelineOutcome::Failed {
        stage: DevStage::Failed,
        reason: format!("worklog answered: {what}"),
    }
}

fn handed_over() -> PipelineOutcome {
    PipelineOutcome::Failed {
        stage: DevStage::Failed,
        reason: "handed to you to take over".to_string(),
    }
}

fn parked() -> PipelineOutcome {
    PipelineOutcome::Failed {
        stage: DevStage::Failed,
        reason: "parked by you".to_string(),
    }
}

/// `DecisionAction::ReclassifyNotSensitive` never runs the pipeline itself
/// — per the plan, reclassifying "needs the 'why' field and still does not
/// auto-run; the user has to start the run again explicitly." A missing or
/// blank "why" is refused rather than silently accepted, so a reclassify
/// can't happen without a recorded reason.
fn reclassified(answer: &Answer) -> PipelineOutcome {
    match answer.why() {
        Some(why) if !why.trim().is_empty() => PipelineOutcome::Failed {
            stage: DevStage::Failed,
            reason: format!(
                "reclassified as not sensitive ({why}) -- this does not resume the run; \
                 start the ticket again explicitly to proceed"
            ),
        },
        _ => PipelineOutcome::Failed {
            stage: DevStage::Failed,
            reason: "reclassifying a sensitive ticket requires a why".to_string(),
        },
    }
}

/// Build the Decision a repeatedly-failing stage raises. The 3 options are
/// deliberately fixed in shape (retry / take over / park) rather than
/// generated per stage — matching the popup mock's own text
/// (`the design notes`'s `.decide` block: "Let the agent add the
/// label and re-run · recommended", "Take over M3 myself", "Park the ticket
/// and write it up") and C9's kink #1 ("options come from deterministic
/// code when they can be listed"): which of retry/take-over/park applies is
/// always listable, so a model is never needed to produce them. The
/// confidences are fixed placeholders until C9's calibration exists —
/// C9 recalibrates these from the ledger, this milestone just has to shape
/// the data C9 will later read.
/// B1: "secret scan on every diff before PR open; a hit blocks the PR
/// with a Decision." Built the same way `build_decision` is (fixed,
/// deterministically listable options — C9 kink #1) but the options name
/// what a human can actually do about a leaked secret, not the generic
/// retry/take-over/park set.
fn build_secret_decision(ticket_id: &str, secret_labels: &[String]) -> Decision {
    let labels_text = if secret_labels.is_empty() {
        "something secret-shaped".to_string()
    } else {
        secret_labels.join(", ")
    };
    // "Rotate, then retry" reaches the coding agent, but never opens the PR
    // with the secret still in the diff: `RetryPipeline` always re-runs the
    // *whole* pipeline, including `verify`'s secret scan, so a diff that
    // still contains the secret raises a fresh `SecretBlocked` outcome
    // rather than silently proceeding to a PR. No option here can bypass
    // that re-scan.
    Decision::build(
        format!("{ticket_id}:secret-blocked"),
        ticket_id.to_string(),
        DecisionKind::SecretInDiff,
        format!("{ticket_id}'s diff was blocked: it contains {labels_text}. What next?"),
        format!("secret scan found: {labels_text}"),
        [
            DecisionOption::new(
                "Rotate the credential, then let the agent retry",
                0.6,
                true,
                DecisionAction::RetryPipeline,
            ),
            DecisionOption::new(
                "Take over this step yourself",
                0.28,
                false,
                DecisionAction::TakeOver,
            ),
            DecisionOption::new(
                "Park the ticket and write it up",
                0.12,
                false,
                DecisionAction::Park,
            ),
        ],
    )
    // Never `SensitiveTicket`, so `build`'s invariant can't fail here —
    // B2's Result-not-panic change (jobs-pipeline/src/dev/decision.rs) means
    // a violation would come back as `Err`, not a crash, but this call site
    // never constructs a shape that could produce one.
    .expect("build_secret_decision never builds a SensitiveTicket decision")
}

/// J1: the host offers no `copilot` assignable actor. One option does the work
/// ("Use the local developer agent", recommended); the other two are the usual
/// hand-over and park, which the Decision shape always carries.
pub fn build_no_coding_agent_decision(ticket_id: &str, reason: &str) -> Decision {
    Decision::build(
        format!("{ticket_id}:no-coding-agent"),
        ticket_id.to_string(),
        DecisionKind::NoCodingAgent,
        format!("{ticket_id}: the coding agent is not available on this host. What next?"),
        reason
            .trim_start_matches(super::coding_agent::NO_CODING_AGENT_PREFIX)
            .to_string(),
        [
            DecisionOption::new(
                "Use the local developer agent",
                0.85,
                true,
                DecisionAction::UseLocalDeveloper,
            ),
            DecisionOption::new(
                "Take this one over yourself",
                0.10,
                false,
                DecisionAction::TakeOver,
            ),
            DecisionOption::new(
                "Park the ticket and write it up",
                0.05,
                false,
                DecisionAction::Park,
            ),
        ],
    )
    .expect("build_no_coding_agent_decision never builds a SensitiveTicket decision")
}

fn build_decision(ticket_id: &str, stage: DevStage, reason: &str) -> Decision {
    Decision::build(
        format!("{ticket_id}:{}", stage.as_str()),
        ticket_id.to_string(),
        DecisionKind::BreakpointFailedTwice,
        format!(
            "{ticket_id} keeps failing at {}. What next?",
            stage.as_str()
        ),
        reason.to_string(),
        [
            DecisionOption::new("Retry once more", 0.71, true, DecisionAction::RetryPipeline),
            DecisionOption::new(
                "Take over this step yourself",
                0.18,
                false,
                DecisionAction::TakeOver,
            ),
            DecisionOption::new(
                "Park the ticket and write it up",
                0.11,
                false,
                DecisionAction::Park,
            ),
        ],
    )
    // Never `SensitiveTicket` (that's `DecisionKind::BreakpointFailedTwice`
    // above), so `build`'s invariant can't fail here.
    .expect("build_decision never builds a SensitiveTicket decision")
    // The gate raises this stop on the second failure at the same stage.
    .with_run_context(stage.as_str(), 2)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dev::coding_agent::{AgentHandle, AgentStatus, CodingAgentError};
    use crate::dev::git_inspector::GitInspectorError;
    use crate::dev::plan::Plan;
    use crate::dev::ticket::Ticket;
    use crate::model_client::ModelClientError;
    use std::cell::Cell;

    fn ticket() -> Ticket {
        Ticket {
            id: "T-1".into(),
            title: "Add a thing".into(),
            description: "Touch `src/a.rs`.".into(),
            repo: "org/repo".into(),
            labels: Vec::new(),
        }
    }

    struct FixedTicket(Ticket);
    impl TicketSource for FixedTicket {
        fn fetch(
            &self,
            ticket_id: &str,
        ) -> Result<Ticket, super::super::ticket::TicketSourceError> {
            if ticket_id == self.0.id {
                Ok(self.0.clone())
            } else {
                Err(super::super::ticket::TicketSourceError(format!(
                    "no such ticket: {ticket_id}"
                )))
            }
        }
    }

    struct Echo;
    impl ModelClient for Echo {
        fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
            Ok(prompt.to_string())
        }
    }

    /// Always reports the agent itself failed — deterministic, so both
    /// attempts fail at the same stage (`Poll`) every time.
    struct AlwaysFailingAgent;
    impl CodingAgent for AlwaysFailingAgent {
        fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
            Ok(AgentHandle("run".to_string()))
        }
        fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            Ok(AgentStatus::Failed {
                reason: "sandbox agent always fails".to_string(),
            })
        }
    }

    /// Fails its first `poll` (well, its first call is `assign`, which
    /// always succeeds here — the flake is in `poll`), then succeeds.
    /// Exercises `DecisionGate::run`'s "retried attempt landed somewhere
    /// else" path: attempt 1 fails at Poll, attempt 2 succeeds outright.
    struct FlakyOnceAgent {
        polls_seen: Cell<usize>,
        pr_url: String,
        branch: String,
    }
    impl CodingAgent for FlakyOnceAgent {
        fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
            Ok(AgentHandle("run".to_string()))
        }
        fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            let seen = self.polls_seen.get();
            self.polls_seen.set(seen + 1);
            if seen == 0 {
                Ok(AgentStatus::Failed {
                    reason: "flaked once".to_string(),
                })
            } else {
                Ok(AgentStatus::PrOpened {
                    pr_url: self.pr_url.clone(),
                    branch: self.branch.clone(),
                })
            }
        }
    }

    /// Fails its first *two* polls, then succeeds — so two `.run()` calls
    /// (what `DecisionGate::run` does internally) both fail at the same
    /// stage and raise a Decision, and a third `.run()` call (what
    /// `resume`'s retry branch does) succeeds. Distinct from
    /// `FlakyOnceAgent`, which only needs a two-attempt `.run()` to already
    /// resolve without ever pausing.
    struct FlakyTwiceAgent {
        polls_seen: Cell<usize>,
        pr_url: String,
        branch: String,
    }
    impl CodingAgent for FlakyTwiceAgent {
        fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
            Ok(AgentHandle("run".to_string()))
        }
        fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            let seen = self.polls_seen.get();
            self.polls_seen.set(seen + 1);
            if seen < 2 {
                Ok(AgentStatus::Failed {
                    reason: format!("flaked (attempt {seen})"),
                })
            } else {
                Ok(AgentStatus::PrOpened {
                    pr_url: self.pr_url.clone(),
                    branch: self.branch.clone(),
                })
            }
        }
    }

    struct FullGit {
        branch: String,
        commits: Vec<String>,
        files: Vec<String>,
    }
    impl GitInspector for FullGit {
        fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
            Ok(branch == self.branch)
        }
        fn commits(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(if branch == self.branch {
                self.commits.clone()
            } else {
                Vec::new()
            })
        }
        fn diff_files(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(if branch == self.branch {
                self.files.clone()
            } else {
                Vec::new()
            })
        }
    }

    /// J1: the capability probe found no `copilot` assignable actor on the host.
    struct NoActorAgent {
        assigns: std::rc::Rc<Cell<usize>>,
    }
    impl CodingAgent for NoActorAgent {
        fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
            self.assigns.set(self.assigns.get() + 1);
            Err(CodingAgentError(format!(
                "{}<host> offers no copilot actor",
                crate::dev::NO_CODING_AGENT_PREFIX
            )))
        }
        fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            unreachable!("nothing was assigned")
        }
    }

    #[test]
    fn no_copilot_actor_ends_in_a_decision_offering_the_local_developer_agent_without_a_retry() {
        let assigns = std::rc::Rc::new(Cell::new(0));
        let gate = DecisionGate::new(DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            NoActorAgent {
                assigns: assigns.clone(),
            },
            FullGit {
                branch: String::new(),
                commits: Vec::new(),
                files: Vec::new(),
            },
        ));
        let GateOutcome::AwaitingDecision(d) = gate.run("T-1") else {
            panic!("expected a decision, not a raw failure");
        };
        assert_eq!(d.kind, DecisionKind::NoCodingAgent);
        assert_eq!(d.options[0].label, "Use the local developer agent");
        assert_eq!(d.options[0].action, DecisionAction::UseLocalDeveloper);
        assert!(d.options[0].recommended && d.has_exactly_one_recommended());
        assert!(d.no_option_reaches_the_coding_agent());
        assert!(
            !d.context.contains("no coding agent:"),
            "the marker is not shown to a person"
        );
        assert_eq!(assigns.get(), 1, "no retry against the same host");
        // Answering option 1 never runs the pipeline.
        let out = gate.resume(
            &d,
            &Answer::Chosen {
                option: 1,
                why: None,
            },
        );
        assert!(
            matches!(out, PipelineOutcome::Failed { stage: DevStage::Failed, ref reason } if reason.contains("local developer agent"))
        );
    }

    #[test]
    fn j13_a_model_that_answers_with_nothing_stops_the_run_at_refine_with_its_words_and_is_not_retried(
    ) {
        struct Silent(std::rc::Rc<Cell<u32>>);
        impl ModelClient for Silent {
            fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
                self.0.set(self.0.get() + 1);
                Err(ModelClientError(
                    "the Copilot CLI returned no assistant output in 3 attempts".to_string(),
                ))
            }
        }
        let calls = std::rc::Rc::new(Cell::new(0));
        let assigns = std::rc::Rc::new(Cell::new(0));
        let gate = DecisionGate::new(DevPipeline::new(
            FixedTicket(ticket()),
            Silent(calls.clone()),
            NoActorAgent {
                assigns: assigns.clone(),
            },
            FullGit {
                branch: String::new(),
                commits: Vec::new(),
                files: Vec::new(),
            },
        ));
        match gate.run("T-1") {
            GateOutcome::Resolved(PipelineOutcome::Failed { stage, reason }) => {
                assert_eq!(stage, DevStage::Refine);
                assert!(
                    reason.contains("no assistant output in 3 attempts"),
                    "{reason}"
                );
            }
            other => panic!("expected a terminal failure at refine, got {other:?}"),
        }
        assert_eq!(calls.get(), 1, "the pipeline was not run a second time");
        assert_eq!(assigns.get(), 0, "nothing was built on an empty answer");
    }

    fn gate_always_fails() -> DecisionGate<FixedTicket, Echo, AlwaysFailingAgent, FullGit> {
        DecisionGate::new(DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            AlwaysFailingAgent,
            FullGit {
                branch: "jobs/t-1".into(),
                commits: vec!["c".into()],
                files: vec![],
            },
        ))
    }

    /// A `SensitiveTicket` decision as an EARLIER version raised it and left it pending on disk. Nothing raises one any more (the
    /// sensitive-ticket stop was removed on 2026-10-19), but `resume` must still answer one safely, so the tests build it by hand.
    fn legacy_sensitive_decision(ticket_id: &str, category: &str, matched: &str) -> Decision {
        Decision::build(
            format!("{ticket_id}:sensitive-ticket"),
            ticket_id.to_string(),
            DecisionKind::SensitiveTicket,
            format!("{ticket_id} looks like a {category} ticket ({matched}). It was not sent to the coding agent. What next?"),
            format!("sensitive-ticket scan matched: {matched} ({category})"),
            [
                DecisionOption::new("Confirm it's a false positive and reclassify (a why is required)", 0.20, false, DecisionAction::ReclassifyNotSensitive),
                DecisionOption::new("Take this one over yourself", 0.55, true, DecisionAction::TakeOver),
                DecisionOption::new("Park the ticket and write it up", 0.25, false, DecisionAction::Park),
            ],
        )
        .expect("the legacy option list never offers RetryPipeline")
    }

    fn sensitive_ticket() -> Ticket {
        Ticket {
            id: "T-SEC".into(),
            title: "Investigate an authentication bypass in SSO".into(),
            description: "See attached logs for the affected endpoint.".into(),
            repo: "org/repo".into(),
            labels: Vec::new(),
        }
    }

    /// Panics if `assign` is ever called — the fixture M2's "a security
    /// ticket is never assigned" breakpoint needs: a coding agent that
    /// would fail loudly (a test failure via panic, not a quiet wrong
    /// answer) the moment the pipeline reaches it at all.
    struct PanicsIfAssigned;
    impl CodingAgent for PanicsIfAssigned {
        fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
            panic!("coding agent was assigned a sensitive ticket — B1 forbids this");
        }
        fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            panic!("coding agent was polled for a sensitive ticket — B1 forbids this");
        }
    }

    #[test]
    fn a_security_pii_or_auth_ticket_goes_through_like_any_other() {
        for (title, description, labels) in [
            (
                "Investigate an authentication bypass in SSO",
                "See attached logs for the affected endpoint.",
                vec![],
            ),
            (
                "Tidy the login page copy",
                "Reword a heading.",
                vec!["security".to_string()],
            ),
            (
                "Mask the SSN in the export",
                "Customer PII leaks into the CSV.",
                vec!["pii".to_string(), "auth".to_string()],
            ),
        ] {
            let mut t = sensitive_ticket();
            t.title = title.into();
            t.description = description.into();
            t.labels = labels;
            let assigns = Cell::new(0usize);
            struct Counts<'a>(&'a Cell<usize>);
            impl CodingAgent for Counts<'_> {
                fn assign(&self, _t: &Ticket, _p: &Plan) -> Result<AgentHandle, CodingAgentError> {
                    self.0.set(self.0.get() + 1);
                    Ok(AgentHandle("run".to_string()))
                }
                fn poll(&self, _h: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
                    Ok(AgentStatus::PrOpened {
                        pr_url: "https://example.test/pr/1".into(),
                        branch: "jobs/t-sec".into(),
                    })
                }
            }
            let gate = DecisionGate::new(DevPipeline::new(
                FixedTicket(t),
                Echo,
                Counts(&assigns),
                FullGit {
                    branch: "jobs/t-sec".into(),
                    commits: vec!["c".into()],
                    files: vec![],
                },
            ));
            let out = gate.run("T-SEC");
            assert!(assigns.get() >= 1, "{title}: the coding agent was assigned");
            if let GateOutcome::AwaitingDecision(d) = &out {
                assert_ne!(
                    d.kind,
                    DecisionKind::SensitiveTicket,
                    "{title}: no sensitive-ticket Decision any more"
                );
            }
        }
    }

    /// The gate hands back both attempts' step records (first, then retry).
    #[test]
    fn run_recorded_returns_the_steps_of_both_attempts() {
        let run = gate_always_fails().run_recorded("T-1", &CancelToken::new());
        assert!(matches!(run.outcome, GateOutcome::AwaitingDecision(_)));
        assert_eq!(run.ticket.as_ref().map(|t| t.id.as_str()), Some("T-1"));
        let steps = run.steps;
        let assigns = steps
            .iter()
            .filter(|s| s.stage == DevStage::Poll && s.detail.contains("agent reported failure"))
            .count();
        assert_eq!(assigns, 2, "steps: {steps:?}");
    }

    /// Same shape as `pipeline.rs`'s `GitWithSecretDiff` fixture, kept as
    /// its own copy here rather than shared across crate boundaries — this
    /// module's own test-only `FullGit` is likewise a local copy, matching
    /// this crate's existing convention of not sharing fixtures across
    /// `#[cfg(test)]` modules.
    struct GitWithSecretDiff {
        branch: String,
        commits: Vec<String>,
        files: Vec<String>,
        diff_body: String,
    }
    impl GitInspector for GitWithSecretDiff {
        fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
            Ok(branch == self.branch)
        }
        fn commits(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(if branch == self.branch {
                self.commits.clone()
            } else {
                Vec::new()
            })
        }
        fn diff_files(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(if branch == self.branch {
                self.files.clone()
            } else {
                Vec::new()
            })
        }
        fn diff_content(&self, _repo: &str, branch: &str) -> Result<String, GitInspectorError> {
            Ok(if branch == self.branch {
                self.diff_body.clone()
            } else {
                String::new()
            })
        }
    }

    /// A secret-blocked run escalates to a Decision on the *first*
    /// occurrence, unlike an ordinary stage failure which needs the same
    /// stage to fail twice. `ScriptedCodingAgent`-equivalent here reports
    /// `PrOpened` on the very first poll, so there is only ever one
    /// pipeline attempt — proving the escalation doesn't wait for a
    /// second one.
    struct ImmediatePrAgent;
    impl CodingAgent for ImmediatePrAgent {
        fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
            Ok(AgentHandle("run-1".to_string()))
        }
        fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            Ok(AgentStatus::PrOpened {
                pr_url: "https://example.invalid/pr/1".to_string(),
                branch: "jobs/t-1".to_string(),
            })
        }
    }

    #[test]
    fn a_secret_in_the_diff_escalates_to_a_decision_on_the_first_attempt() {
        let planted_token = format!("ghp_{}", "B".repeat(36));
        let gate = DecisionGate::new(DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            ImmediatePrAgent,
            GitWithSecretDiff {
                branch: "jobs/t-1".into(),
                commits: vec!["c".into()],
                files: vec![],
                diff_body: format!("+api_key = \"{planted_token}\""),
            },
        ));

        match gate.run("T-1") {
            GateOutcome::AwaitingDecision(decision) => {
                assert!(decision.id.ends_with(":secret-blocked"));
                assert!(decision.has_exactly_one_recommended());
            }
            other => panic!("expected AwaitingDecision on the first attempt, got {other:?}"),
        }
    }

    #[test]
    fn same_stage_failing_twice_raises_a_decision() {
        let gate = gate_always_fails();
        match gate.run("T-1") {
            GateOutcome::AwaitingDecision(decision) => {
                assert_eq!(decision.ticket_id, "T-1");
                assert!(decision.has_exactly_one_recommended());
                assert_eq!(decision.options.len(), 3);
            }
            other => panic!("expected AwaitingDecision, got {other:?}"),
        }
    }

    #[test]
    fn a_retry_that_lands_verified_never_raises_a_decision() {
        let gate = DecisionGate::new(DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            FlakyOnceAgent {
                polls_seen: Cell::new(0),
                pr_url: "https://example.invalid/pr/1".into(),
                branch: "jobs/t-1".into(),
            },
            FullGit {
                branch: "jobs/t-1".into(),
                commits: vec!["c".into()],
                files: vec!["src/a.rs".to_string()],
            },
        ));
        match gate.run("T-1") {
            GateOutcome::Resolved(outcome) => assert!(outcome.is_verified()),
            other => panic!("expected Resolved(Verified), got {other:?}"),
        }
    }

    #[test]
    fn resume_option_1_retries_the_pipeline() {
        // Reuses the same gate instance across run() and resume() so the
        // flaky agent's shared Cell state is what makes the eventual retry
        // succeed — exactly the in-process behaviour the module doc says a
        // real restart cannot rely on; this is deliberately an ordinary
        // in-process unit test of the retry branch itself, not the
        // restart-survives-it breakpoint (that's jobs-core's job).
        let gate = DecisionGate::new(DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            FlakyTwiceAgent {
                polls_seen: Cell::new(0),
                pr_url: "https://example.invalid/pr/1".into(),
                branch: "jobs/t-1".into(),
            },
            FullGit {
                branch: "jobs/t-1".into(),
                commits: vec!["c".into()],
                files: vec!["src/a.rs".to_string()],
            },
        ));
        // Both of run()'s attempts fail (seen 0 and 1), landing on the same
        // stage twice, so it raises a Decision rather than resolving.
        match gate.run("T-1") {
            GateOutcome::AwaitingDecision(_) => {}
            other => panic!("expected AwaitingDecision after two failing attempts, got {other:?}"),
        }
        // The third poll (seen == 2) succeeds — resume's retry branch is
        // what reaches it. The persisted Decision is exactly what `run`
        // would have raised for this same failure (same stage: Poll).
        let decision = build_decision("T-1", DevStage::Poll, "flaked (attempt 1)");
        let outcome = gate.resume(
            &decision,
            &Answer::Chosen {
                option: 1,
                why: None,
            },
        );
        assert!(outcome.is_verified());
    }

    #[test]
    fn resume_option_2_hands_over_without_touching_the_pipeline() {
        let gate = gate_always_fails();
        let decision = build_decision("T-1", DevStage::Poll, "sandbox agent always fails");
        let outcome = gate.resume(
            &decision,
            &Answer::Chosen {
                option: 2,
                why: Some("I know what's wrong".to_string()),
            },
        );
        match outcome {
            PipelineOutcome::Failed { reason, .. } => assert!(reason.contains("take over")),
            other => panic!("expected Failed, got {other:?}"),
        }
    }

    #[test]
    fn resume_option_3_parks_without_touching_the_pipeline() {
        let gate = gate_always_fails();
        let decision = build_decision("T-1", DevStage::Poll, "sandbox agent always fails");
        let outcome = gate.resume(
            &decision,
            &Answer::Chosen {
                option: 3,
                why: None,
            },
        );
        match outcome {
            PipelineOutcome::Failed { reason, .. } => assert!(reason.contains("parked")),
            other => panic!("expected Failed, got {other:?}"),
        }
    }

    #[test]
    fn resume_other_carries_the_free_text_as_the_reason() {
        let gate = gate_always_fails();
        let decision = build_decision("T-1", DevStage::Poll, "sandbox agent always fails");
        let outcome = gate.resume(
            &decision,
            &Answer::Other {
                text: "rebase onto main first".to_string(),
                why: None,
            },
        );
        match outcome {
            PipelineOutcome::Failed { reason, .. } => {
                assert_eq!(reason, "rebase onto main first")
            }
            other => panic!("expected Failed, got {other:?}"),
        }
    }

    #[test]
    fn resume_rejects_an_out_of_range_option_clearly_instead_of_panicking() {
        let gate = gate_always_fails();
        let decision = build_decision("T-1", DevStage::Poll, "sandbox agent always fails");
        let outcome = gate.resume(
            &decision,
            &Answer::Chosen {
                option: 9,
                why: None,
            },
        );
        match outcome {
            PipelineOutcome::Failed { reason, .. } => assert!(reason.contains('9')),
            other => panic!("expected Failed, got {other:?}"),
        }
    }

    fn chosen(option: u8) -> Answer {
        Answer::Chosen { option, why: None }
    }

    /// **The core restart-safety regression test.** Builds each Decision
    /// fresh from scratch, exactly as `jobs-core`'s
    /// `decision_rpc::handle_answer` reconstructs one from the pending
    /// store's JSON payload after a real restart, rather than reusing
    /// anything `run` produced in-process. Runs across all 3 Decision kinds
    /// so this isn't one example standing in for the guarantee: whatever
    /// `resume` does is driven entirely by the persisted `action`, never by
    /// the option's bare index or by anything left over in `DecisionGate`
    /// itself.
    #[test]
    fn resume_after_a_restart_dispatches_by_the_persisted_action_for_every_kind() {
        // BreakpointFailedTwice: option 1 -> RetryPipeline (reaches the
        // agent and re-verifies), 2 -> TakeOver, 3 -> Park.
        {
            let gate = gate_always_fails();
            let decision = build_decision("T-1", DevStage::Poll, "reason");
            assert_eq!(decision.kind, DecisionKind::BreakpointFailedTwice);

            let retried = gate.resume(&decision, &chosen(1));
            // AlwaysFailingAgent still fails, so RetryPipeline lands back on
            // Failed at Poll rather than Verified -- the point here is that
            // it actually re-ran the pipeline, not that it succeeded.
            match retried {
                PipelineOutcome::Failed { stage, .. } => assert_eq!(stage, DevStage::Poll),
                other => panic!("expected RetryPipeline to re-run the pipeline, got {other:?}"),
            }

            let handed = gate.resume(&decision, &chosen(2));
            assert!(
                matches!(handed, PipelineOutcome::Failed { ref reason, .. } if reason.contains("take over"))
            );

            let park = gate.resume(&decision, &chosen(3));
            assert!(
                matches!(park, PipelineOutcome::Failed { ref reason, .. } if reason.contains("parked"))
            );
        }

        // SecretInDiff: same 3 actions, different Decision kind.
        {
            let gate = gate_always_fails();
            let decision = build_secret_decision("T-1", &["GitHub token".to_string()]);
            assert_eq!(decision.kind, DecisionKind::SecretInDiff);

            let retried = gate.resume(&decision, &chosen(1));
            match retried {
                PipelineOutcome::Failed { stage, .. } => assert_eq!(stage, DevStage::Poll),
                other => panic!("expected RetryPipeline to re-run the pipeline, got {other:?}"),
            }
            let handed = gate.resume(&decision, &chosen(2));
            assert!(
                matches!(handed, PipelineOutcome::Failed { ref reason, .. } if reason.contains("take over"))
            );
            let park = gate.resume(&decision, &chosen(3));
            assert!(
                matches!(park, PipelineOutcome::Failed { ref reason, .. } if reason.contains("parked"))
            );
        }

        // SensitiveTicket: option 1 is now ReclassifyNotSensitive (never
        // reaches the agent), 2 -> TakeOver, 3 -> Park.
        {
            let gate = DecisionGate::new(DevPipeline::new(
                FixedTicket(sensitive_ticket()),
                Echo,
                PanicsIfAssigned,
                FullGit {
                    branch: "jobs/t-sec".into(),
                    commits: vec!["c".into()],
                    files: vec![],
                },
            ));
            let decision = legacy_sensitive_decision("T-SEC", "auth", "authentication bypass");
            assert_eq!(decision.kind, DecisionKind::SensitiveTicket);

            let reclassified = gate.resume(
                &decision,
                &Answer::Chosen {
                    option: 1,
                    why: Some("checked with the reporter, it's a UI copy ticket".to_string()),
                },
            );
            assert!(matches!(
                reclassified,
                PipelineOutcome::Failed { ref reason, .. }
                    if reason.contains("reclassified") && reason.contains("does not resume")
            ));

            let handed = gate.resume(&decision, &chosen(2));
            assert!(
                matches!(handed, PipelineOutcome::Failed { ref reason, .. } if reason.contains("take over"))
            );

            let park = gate.resume(&decision, &chosen(3));
            assert!(
                matches!(park, PipelineOutcome::Failed { ref reason, .. } if reason.contains("parked"))
            );
        }
    }

    /// **The critical B1 regression test.** A `SensitiveTicket` decision
    /// cannot reach the coding agent through *any* answer, including a
    /// forged persisted payload that claims option 1's action is
    /// `RetryPipeline` — exactly the shape the original defect produced
    /// (option 1 always meant "run the pipeline", whatever Decision it
    /// belonged to, after a restart). `PanicsIfAssigned` fails the test
    /// loudly (a panic, never a quietly wrong answer) the moment
    /// `CodingAgent::assign` is ever called.
    #[test]
    fn a_sensitive_ticket_cannot_reach_the_agent_through_any_answer_even_a_forged_one() {
        let gate = DecisionGate::new(DevPipeline::new(
            FixedTicket(sensitive_ticket()),
            Echo,
            PanicsIfAssigned,
            FullGit {
                branch: "jobs/t-sec".into(),
                commits: vec!["c".into()],
                files: vec![],
            },
        ));

        let honest = legacy_sensitive_decision("T-SEC", "security", "exploit");

        // Every legitimately-built option, answered every way -- none of
        // them may reach the agent (PanicsIfAssigned would catch it if one
        // did).
        for option in 1..=3u8 {
            let _ = gate.resume(&honest, &chosen(option));
        }
        let _ = gate.resume(
            &honest,
            &Answer::Other {
                text: "just run it".to_string(),
                why: None,
            },
        );

        // The forged case: round-trip the honest decision through JSON
        // (simulating a restart reading the pending store) and then
        // corrupt option 1's action to `RetryPipeline` by hand -- the
        // shape a bug or a tampered payload could produce. `resume` must
        // still refuse it rather than trusting what's on disk.
        let mut forged: Decision =
            serde_json::from_value(serde_json::to_value(&honest).unwrap()).unwrap();
        forged.options[0].action = DecisionAction::RetryPipeline;
        assert_eq!(forged.kind, DecisionKind::SensitiveTicket);

        let outcome = gate.resume(&forged, &chosen(1));
        match outcome {
            PipelineOutcome::Failed { reason, .. } => {
                assert!(
                    reason.contains("refused"),
                    "expected an explicit refusal, got: {reason}"
                );
            }
            other => panic!(
                "a forged RetryPipeline action on a SensitiveTicket decision must never \
                 resolve to anything but a refusal, got {other:?}"
            ),
        }
    }

    /// Property test (B1): no Decision this module can ever build for
    /// `DecisionKind::SensitiveTicket` contains an option whose action
    /// reaches the coding agent. Generates decisions across every
    /// `SensitiveCategory`, several matched phrases, and several ticket
    /// ids — `Decision::build`'s own assertion would already catch a
    /// violation (this test would fail via panic-as-test-failure), but this
    /// also checks the invariant explicitly per-decision so a future
    /// relaxation of that assertion doesn't silently stop being checked
    /// here too.
    #[test]
    fn no_generated_sensitive_ticket_decision_ever_reaches_the_coding_agent() {
        let categories = ["security", "pii", "auth"];
        let matched_phrases = ["exploit", "cve-2024-1234", "ssn", "authentication bypass"];
        let ticket_ids = ["T-1", "JOBS-99999", "x", ""];

        let mut generated = 0;
        for &category in &categories {
            for &matched in &matched_phrases {
                for &ticket_id in &ticket_ids {
                    let decision = legacy_sensitive_decision(ticket_id, category, matched);
                    assert_eq!(decision.kind, DecisionKind::SensitiveTicket);
                    assert!(
                        decision.no_option_reaches_the_coding_agent(),
                        "category={category:?} matched={matched:?} ticket_id={ticket_id:?} \
                         produced a SensitiveTicket decision with an agent-reaching option"
                    );
                    assert_eq!(decision.options.len(), 3);
                    assert!(decision.has_exactly_one_recommended());
                    generated += 1;
                }
            }
        }
        assert_eq!(
            generated,
            categories.len() * matched_phrases.len() * ticket_ids.len()
        );
    }

    /// M3 breakpoint: "every Decision has 3 options + Other" — a property
    /// test over generated decisions rather than one example. Generates a
    /// decision for every `DevStage` crossed with several reasons and
    /// ticket ids, and checks the invariant holds for all of them.
    #[test]
    fn every_generated_decision_has_3_options_and_exactly_one_recommended() {
        let stages = [
            DevStage::Fetch,
            DevStage::Refine,
            DevStage::Plan,
            DevStage::Assign,
            DevStage::Poll,
            DevStage::Verify,
        ];
        let reasons = [
            "agent reported failure",
            "",
            "a very long reason that goes on for a while describing exactly what went wrong in detail",
            "unicode ☃ reason",
        ];
        let ticket_ids = ["T-1", "JOBS-99999", "x", ""];

        let mut generated = 0;
        for &stage in &stages {
            for &reason in &reasons {
                for &ticket_id in &ticket_ids {
                    let decision = build_decision(ticket_id, stage, reason);
                    assert_eq!(
                        decision.options.len(),
                        3,
                        "stage={stage:?} reason={reason:?} ticket_id={ticket_id:?}"
                    );
                    assert!(
                        decision.has_exactly_one_recommended(),
                        "stage={stage:?} reason={reason:?} ticket_id={ticket_id:?}"
                    );
                    // Other is structural, not a 4th option: Answer::Other
                    // exists independent of `decision.options`, so every
                    // Decision this function can ever build already has it.
                    let _other_is_always_available: Answer = Answer::Other {
                        text: "anything".to_string(),
                        why: None,
                    };
                    generated += 1;
                }
            }
        }
        assert_eq!(generated, stages.len() * reasons.len() * ticket_ids.len());
    }

    /// Mutation: a retry that fails at a *different* stage is the retry's own result, not a decision about the first stage.
    #[test]
    fn a_retry_failing_at_another_stage_resolves_instead_of_raising_a_decision() {
        let gate = DecisionGate::new(DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            FlakyOnceAgent {
                polls_seen: Cell::new(0),
                pr_url: "https://example.invalid/pr/1".into(),
                branch: "jobs/t-1".into(),
            },
            FullGit {
                branch: "jobs/somewhere-else".into(),
                commits: Vec::new(),
                files: Vec::new(),
            },
        ));
        match gate.run("T-1") {
            GateOutcome::Resolved(PipelineOutcome::Failed { stage, .. }) => {
                assert_ne!(stage, DevStage::Poll, "the first attempt failed at poll");
            }
            other => panic!("expected Resolved(Failed) at the retry's stage, got {other:?}"),
        }
    }

    /// Mutation: a reclassify with a blank why is refused, same as a missing one.
    #[test]
    fn reclassifying_with_a_blank_why_is_refused() {
        let decision = legacy_sensitive_decision("T-SEC", "auth", "authentication bypass");
        for why in [None, Some(""), Some("   	")] {
            let outcome = reclassified(&Answer::Chosen {
                option: 1,
                why: why.map(str::to_string),
            });
            assert!(
                matches!(outcome, PipelineOutcome::Failed { ref reason, .. } if reason.contains("requires a why")),
                "why {why:?} was accepted"
            );
        }
        assert_eq!(
            decision.options[0].action,
            DecisionAction::ReclassifyNotSensitive
        );
    }
}
