//! Record-and-replay drivers for a whole run. Recording wraps the four real
//! ports with decorators and drives the unmodified `DevPipeline` (or
//! `DecisionGate`); replay drives the same code with ports that read only the
//! trace.

use jobs_pipeline::dev::{
    AdHocInput, Answer, CodingAgent, DecisionGate, DevPipeline, GateOutcome, GateRun, GitInspector,
    PipelineRun, PullRequests, StepRecord, TicketSource,
};
use jobs_pipeline::model_client::ModelClient;
use jobs_pipeline::CancelToken;

use crate::record::Recorder;
use crate::replay::{Replay, ReplayError};
use crate::trace::{hash_text, AdhocMeta, RunResult, Trace};

fn step_lines(steps: &[StepRecord]) -> Vec<String> {
    steps
        .iter()
        .map(|s| format!("{}: {}", s.stage.as_str(), s.detail))
        .collect()
}

fn result(kind: &str, outcome: String, steps: Vec<String>, resume: Option<String>) -> RunResult {
    RunResult {
        kind: kind.to_string(),
        outcome_hash: hash_text(&outcome),
        outcome,
        step_hashes: steps.iter().map(|s| hash_text(s)).collect(),
        steps,
        resume_hash: resume.as_deref().map(hash_text),
        resume_outcome: resume,
    }
}

/// Record one `DevPipeline` run.
pub fn record_dev_run<T, M, C, G>(
    run_id: &str,
    ticket_id: &str,
    ports: (T, M, C, G),
    cancel: &CancelToken,
    max_poll_attempts: Option<usize>,
) -> (PipelineRun, Trace)
where
    T: TicketSource,
    M: ModelClient,
    C: CodingAgent,
    G: GitInspector,
{
    let rec = Recorder::new(cancel);
    let mut pipe = DevPipeline::new(
        rec.ticket_source(ports.0),
        rec.model(ports.1),
        rec.agent(ports.2),
        rec.git(ports.3),
    );
    if let Some(n) = max_poll_attempts {
        pipe = pipe.with_max_poll_attempts(n);
    }
    let max = pipe.max_poll_attempts();
    let start = cancel.is_cancelled();
    let run = pipe.run_with_cancel(ticket_id, cancel);
    let res = result(
        "dev_pipeline",
        format!("{:?}", run.outcome),
        step_lines(&run.steps),
        None,
    );
    let trace = rec.finish(run_id, ticket_id, max, start, None, res);
    (run, trace)
}

/// Record one `DecisionGate` run, optionally answering a decision stop with
/// `resume_option` (1-based, as `Answer::Chosen`).
pub fn record_gate_run<T, M, C, G>(
    run_id: &str,
    ticket_id: &str,
    ports: (T, M, C, G),
    cancel: &CancelToken,
    max_poll_attempts: Option<usize>,
    resume_option: Option<u8>,
) -> (GateRun, Trace)
where
    T: TicketSource,
    M: ModelClient,
    C: CodingAgent,
    G: GitInspector,
{
    let rec = Recorder::new(cancel);
    let mut pipe = DevPipeline::new(
        rec.ticket_source(ports.0),
        rec.model(ports.1),
        rec.agent(ports.2),
        rec.git(ports.3),
    );
    if let Some(n) = max_poll_attempts {
        pipe = pipe.with_max_poll_attempts(n);
    }
    let max = pipe.max_poll_attempts();
    let start = cancel.is_cancelled();
    let gate = DecisionGate::new(pipe);
    let run = gate.run_recorded(ticket_id, cancel);
    let resume = resume_outcome(&gate, &run.outcome, resume_option);
    let res = result(
        "decision_gate",
        format!("{:?}", run.outcome),
        step_lines(&run.steps),
        resume,
    );
    let trace = rec.finish(run_id, ticket_id, max, start, resume_option, res);
    (run, trace)
}

fn resume_outcome<T, M, C, G>(
    gate: &DecisionGate<T, M, C, G>,
    outcome: &GateOutcome,
    option: Option<u8>,
) -> Option<String>
where
    T: TicketSource,
    M: ModelClient,
    C: CodingAgent,
    G: GitInspector,
{
    match (outcome, option) {
        (GateOutcome::AwaitingDecision(d), Some(option)) => Some(format!(
            "{:?}",
            gate.resume(d, &Answer::Chosen { option, why: None })
        )),
        _ => None,
    }
}

/// Record one ad-hoc `run_from_branch` run (no ticket fetch, model or agent
/// call is expected, but every port is still wrapped so a call would show).
pub fn record_adhoc_run<T, M, C, G>(
    run_id: &str,
    input: &AdHocInput,
    ports: (T, M, C, G),
    prs: &dyn PullRequests,
    cancel: &CancelToken,
) -> (PipelineRun, Trace)
where
    T: TicketSource,
    M: ModelClient,
    C: CodingAgent,
    G: GitInspector,
{
    let rec = Recorder::new(cancel);
    let pipe = DevPipeline::new(
        rec.ticket_source(ports.0),
        rec.model(ports.1),
        rec.agent(ports.2),
        rec.git(ports.3),
    );
    let traced_prs = rec.pull_requests(prs);
    let start = cancel.is_cancelled();
    let run = pipe.run_from_branch(input, &traced_prs, cancel);
    let res = result(
        "adhoc",
        format!("{:?}", run.outcome),
        step_lines(&run.steps),
        None,
    );
    let mut trace = rec.finish(
        run_id,
        &input.key,
        pipe.max_poll_attempts(),
        start,
        None,
        res,
    );
    trace.adhoc = Some(AdhocMeta {
        key: input.key.clone(),
        repo: input.repo.clone(),
        branch: input.branch.clone(),
        base: input.base.clone(),
        title: input.title.clone(),
    });
    (run, trace)
}

/// Record a pure-check run (no ports): each `(name, input, result)` becomes
/// one event, and the run's steps are the results in order.
pub fn record_checks(run_id: &str, label: &str, checks: &[(String, String, String)]) -> Trace {
    let cancel = CancelToken::new();
    let rec = Recorder::new(&cancel);
    for (name, input, res) in checks {
        rec.check(name, input, res);
    }
    let steps: Vec<String> = checks.iter().map(|c| c.2.clone()).collect();
    rec.finish(
        run_id,
        label,
        0,
        false,
        None,
        result("checks", steps.join("\n"), steps, None),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayReport {
    pub outcome_matches: bool,
    pub steps_match: bool,
    pub resume_matches: bool,
    pub problems: Vec<ReplayError>,
    pub ports_called: usize,
}

impl ReplayReport {
    /// Same outcome, same step list, nothing diverged or redacted.
    pub fn is_identical(&self) -> bool {
        self.outcome_matches && self.steps_match && self.resume_matches && self.problems.is_empty()
    }
}

/// Replay a trace with no ports, network or model: every answer comes from
/// the trace. Works on in-memory traces always, and on sanitized ones only
/// while no event was redacted.
pub fn replay(trace: &Trace) -> ReplayReport {
    // A sanitized trace that lost its ticket id or any output cannot be
    // replayed: say so instead of running against invented values.
    if trace.sanitized && (trace.ticket_id_redacted || trace.redacted_events() > 0) {
        let mut problems: Vec<ReplayError> = trace
            .events
            .iter()
            .filter(|e| e.redacted)
            .map(|e| ReplayError::Redacted {
                seq: e.seq,
                port: e.port.clone(),
            })
            .collect();
        if problems.is_empty() {
            problems.push(ReplayError::Redacted {
                seq: 0,
                port: "ticket_id".into(),
            });
        }
        return ReplayReport {
            outcome_matches: false,
            steps_match: false,
            resume_matches: false,
            problems,
            ports_called: 0,
        };
    }

    let cancel = CancelToken::new();
    if trace.cancelled_at_start {
        cancel.cancel();
    }
    let rp = Replay::new(trace, &cancel);

    if trace.result.kind == "checks" {
        let steps: Vec<String> = trace
            .events
            .iter()
            .filter_map(|e| e.output.as_ref()?.get("ok")?.as_str().map(str::to_string))
            .collect();
        let hashes: Vec<String> = steps.iter().map(|s| hash_text(s)).collect();
        let problems = trace
            .events
            .iter()
            .filter(|e| e.output.is_none())
            .map(|e| ReplayError::Redacted {
                seq: e.seq,
                port: e.port.clone(),
            })
            .collect::<Vec<_>>();
        return ReplayReport {
            outcome_matches: hash_text(&steps.join("\n")) == trace.result.outcome_hash,
            steps_match: hashes == trace.result.step_hashes,
            resume_matches: true,
            problems,
            ports_called: 0,
        };
    }

    let pipe = DevPipeline::new(rp.ticket_source(), rp.model(), rp.agent(), rp.git())
        .with_max_poll_attempts(trace.max_poll_attempts);

    let (outcome, steps, resume) =
        if let ("adhoc", Some(a)) = (trace.result.kind.as_str(), &trace.adhoc) {
            let input = AdHocInput {
                key: a.key.clone(),
                repo: a.repo.clone(),
                branch: a.branch.clone(),
                base: a.base.clone(),
                title: a.title.clone(),
            };
            let run = pipe.run_from_branch(&input, &rp.pull_requests(), &cancel);
            (format!("{:?}", run.outcome), step_lines(&run.steps), None)
        } else if trace.result.kind == "decision_gate" {
            let gate = DecisionGate::new(pipe);
            let run = gate.run_recorded(&trace.ticket_id, &cancel);
            let resume = resume_outcome(&gate, &run.outcome, trace.resume_option);
            (format!("{:?}", run.outcome), step_lines(&run.steps), resume)
        } else {
            let run = pipe.run_with_cancel(&trace.ticket_id, &cancel);
            (format!("{:?}", run.outcome), step_lines(&run.steps), None)
        };

    let problems = rp.finish();
    ReplayReport {
        outcome_matches: hash_text(&outcome) == trace.result.outcome_hash,
        steps_match: steps.iter().map(|s| hash_text(s)).collect::<Vec<_>>()
            == trace.result.step_hashes,
        resume_matches: resume.as_deref().map(hash_text) == trace.result.resume_hash,
        problems,
        ports_called: trace.port_calls(),
    }
}
