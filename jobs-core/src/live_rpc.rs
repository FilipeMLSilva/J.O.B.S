//! `pipeline/runLive` (the design notes milestone B8): the production Dev
//! path. Same machinery as `pipeline/runGuarded` — `DecisionGate` around
//! `DevPipeline`, so the secret scan, the
//! retry-then-ask policy and `jobs-guard`'s `Gate::check` all still decide
//! here in Rust — but wired to the *remote* ports (`live_ports.rs`), which
//! ask the TS extension to do the Jira/`gh`/git I/O over the bridge while
//! this handler blocks. The sandbox path (`pipeline/run`, `runGuarded`)
//! stays for tests and the golden gate.
//!
//! Params: `{ "ticket_id": "<key>", "storagePath": "<extension storage>",
//! "agentMaxWaitMinutes"?: n, "agentPollIntervalSeconds"?: n }`, the first two
//! required — a live run never falls back to the sandbox ticket, and the
//! storage path is where the mode is read from, a decision is persisted and
//! an incident report is written. The two optional numbers bound the
//! coding-agent wait: attempts = ceil(wait / interval), defaulting to 60 min
//! at 45 s (the tunables `agent.maxWaitMinutes`, `agent.pollIntervalSeconds`).
//!
//! Also optional: `maxContextChars` (D7 context cap, `context_rpc`), and for
//! multi-repo routing (C4/C3) `routeConfig: {repos, defaultRepo?}` from
//! `jobs.routing.repos` plus `searchRoots` (the workspace's parent folder).
//! With a config, the ticket is routed at its first fetch
//! (`route_rpc::route_and_plan`): one route runs as before against that repo;
//! several run one pipeline per repo in landing order, each repo's milestones
//! recorded in the ticket's living plan (`plan_rpc`); an unrouted repo stops
//! the run with an `UnroutedRepo` popup carrying the proposals.
//!
//! Answers use `runGuarded`'s shape: `{status: "resolved" | "awaiting_decision"
//! | "refused", mode, outcome | decision, incidentReport}`.

use std::cell::RefCell;
use std::path::Path;

use jobs_bridge::{error_codes, Outbound, RpcErrorObject};
use jobs_core::control::{incident_reports_dir, KillSwitch, STOPPED_REFUSAL};
use jobs_core::incident_classify::{known_for_repo, write_dev_report_with_known};
use jobs_core::live_ports::{
    RemoteCodingAgent, RemoteGitInspector, RemoteLink, RemoteModelClient, RemoteTicketSource,
};
use jobs_core::pipeline_run::outcome_to_json;
use jobs_core::ticket_lock;
use jobs_guard::{Gate, Mode, Tool};
use jobs_pipeline::dev::{
    poll_attempts_for_wait, AgentHandle, AgentStatus, CodingAgent, CodingAgentError, Decision,
    DecisionAction, DecisionGate, DecisionKind, DecisionOption, DevPipeline, GateOutcome,
    PipelineOutcome, Ticket, TicketSource, TicketSourceError,
};
use jobs_plan::State;
use jobs_route::{RouteConfig, RouteTicket, Routing};
use serde_json::{json, Value};

use crate::decision_rpc::{
    local_decisions_from_params, persist_decision, route_decision, Routed, SharedState,
};
use crate::mode_rpc::persisted_mode;
use crate::plan_rpc::{load_plan, save_plan};

// The wait for the coding agent and the time between polls, when the extension sends none, are the tunables
// `agent.maxWaitMinutes` (60) and `agent.pollIntervalSeconds` (45) in jobs-resilience, read at call time.

/// Poll attempts for a `pipeline/runLive` call's params.
pub(crate) fn poll_attempts_from_params(params: &Value) -> usize {
    let positive = |key: &str, default: u64| {
        params
            .get(key)
            .and_then(Value::as_u64)
            .filter(|n| *n > 0)
            .unwrap_or(default)
    };
    poll_attempts_for_wait(
        positive(
            "agentMaxWaitMinutes",
            jobs_resilience::tunable("agent.maxWaitMinutes"),
        ),
        positive(
            "agentPollIntervalSeconds",
            jobs_resilience::tunable("agent.pollIntervalSeconds"),
        ),
    )
}

/// Build the `extra` closure for `Bridge::serve_with_outbound`.
pub fn dispatch(
    state: SharedState,
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value, &mut dyn Outbound) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params, out| match method {
        "pipeline/runLive" => Some(handle_run_live(&state, params, &kill_switch, out)),
        _ => None,
    }
}

fn refused(mode: Mode, reason: impl Into<String>) -> Value {
    let reason = reason.into();
    json!({
        "status": "refused",
        "mode": mode.as_str(),
        "outcome": { "status": "refused", "reason": reason },
        "incidentReport": Value::Null,
    })
}

fn invalid_params(message: &str) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, message)
}

pub(crate) fn handle_run_live(
    state: &SharedState,
    params: &Value,
    kill_switch: &KillSwitch,
    out: &mut dyn Outbound,
) -> Result<Value, RpcErrorObject> {
    let ticket_id = params
        .get("ticket_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_params("'pipeline/runLive' requires a string 'ticket_id'"))?;
    let storage_path = params
        .get("storagePath")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| invalid_params("'pipeline/runLive' requires a string 'storagePath'"))?;

    // The sidecar's own persisted mode decides, through the same
    // `Gate::check` the pipeline uses at its assign step — checked here up
    // front so a PO-mode call is refused before anything reaches Jira.
    let mode = persisted_mode(storage_path);
    if let Err(refusal) = Gate::check(mode, Tool::CodingAgentAssign) {
        return Ok(refused(mode, refusal.to_string()));
    }
    if kill_switch.is_stopped() {
        return Ok(refused(mode, STOPPED_REFUSAL));
    }

    // One run per ticket across processes (the sidecar of another CLI run or editor window included). A refusal writes nothing.
    let _ticket_lock = match ticket_lock::acquire(storage_path, ticket_id) {
        Ok(ticket_lock::Acquired::Held(lock)) => lock,
        Ok(ticket_lock::Acquired::Busy(holder)) => {
            return Ok(refused(
                mode,
                ticket_lock::refusal(ticket_id, holder.as_ref()),
            ));
        }
        Err(why) => {
            return Ok(refused(
                mode,
                format!("{ticket_id}: J.O.B.S could not take the ticket lock, so nothing was started — {why}"),
            ));
        }
    };
    let lock_notes: Vec<String> = _ticket_lock
        .reclaim_note()
        .map(str::to_string)
        .into_iter()
        .collect();

    let registered = kill_switch.register();
    jobs_expose::set_repo(None);
    let _repo_scope = RepoScope;
    let guard = crate::budget_rpc::guard_for_run(params, storage_path, registered.token());
    let cap = crate::context_rpc::cap_for_run(params);
    let rec = jobs_trace::Recorder::new(registered.token());
    let trace_id = crate::trace_rpc::new_trace_id("live");
    let started_cancelled = registered.token().is_cancelled();
    let link = RemoteLink::new(out);
    let max_poll = poll_attempts_from_params(params);
    let route_config = route_config_from_params(params);
    let roots: Vec<String> = crate::route_rpc::roots_param(params)
        .into_iter()
        .map(str::to_string)
        .collect();
    let route_state = RefCell::new(RouteRun::default());
    let local_handoff: RefCell<Option<String>> = RefCell::new(None);
    let gate = DecisionGate::new(
        DevPipeline::new(
            rec.ticket_source(RoutingSource {
                inner: RemoteTicketSource(&link),
                config: route_config.as_ref(),
                storage: storage_path,
                state: &route_state,
                handoff: &local_handoff,
            }),
            rec.model(cap.model(guard.model(RemoteModelClient(&link)))),
            LocalAwareAgent {
                inner: rec.agent(RemoteCodingAgent(&link)),
                handoff: &local_handoff,
                default_local: default_written_locally(params),
            },
            rec.git(RemoteGitInspector(&link)),
        )
        .with_max_poll_attempts(max_poll),
    );
    let mut run = gate.run_recorded(ticket_id, registered.token());
    let mut steps = run.steps.clone();
    let mut repo_results: Vec<Value> = Vec::new();
    let mut plan_notes: Vec<String> = Vec::new();

    // C4/C3: one pipeline per routed repo in landing order; the plan records
    // each verified step. A stop (anything but verified) ends the chain.
    let repos = route_state.borrow().order();
    let halted = route_state.borrow().halted;
    if !halted {
        for (i, repo) in repos.iter().enumerate() {
            if i > 0 {
                route_state.borrow_mut().scope = Some(i);
                run = gate.run_recorded(ticket_id, registered.token());
                steps.extend(run.steps.clone());
            }
            if !run.steps.is_empty() {
                plan_begin(storage_path, ticket_id, repo, &mut plan_notes);
            }
            let verified = matches!(&run.outcome, GateOutcome::Resolved(o) if o.is_verified());
            repo_results.push(json!({
                "repo": repo,
                "status": match &run.outcome {
                    GateOutcome::Resolved(o) => outcome_to_json(o)["status"].clone(),
                    GateOutcome::AwaitingDecision(_) => json!("awaiting_decision"),
                },
            }));
            if !verified {
                break;
            }
            plan_verified(storage_path, ticket_id, repo, &mut plan_notes);
        }
    }
    drop(registered);
    let budget_stop = crate::budget_rpc::finish(&guard, storage_path);
    let cap_note = crate::context_rpc::finish(&cap, storage_path);
    let trace_path = crate::trace_rpc::seal_and_save_with_notes(
        &rec,
        storage_path,
        &trace_id,
        ticket_id,
        max_poll,
        started_cancelled,
        "decision_gate",
        format!("{:?}", run.outcome),
        crate::trace_rpc::step_lines(&steps),
        None,
        lock_notes,
    );

    let known = known_for_repo(run.ticket.as_ref().map_or("", |t| t.repo.as_str()));
    let ambiguous = route_state.borrow().ambiguous.clone();
    let nothing_routed = route_state.borrow().nothing_routed;
    let mut answer = if halted && nothing_routed {
        // J15: no repo to work in. A decision is raised; a second run routes again, because nothing was saved.
        let decision = nothing_routed_decision(ticket_id);
        let payload = persist_decision(state, &decision)?;
        json!({
            "status": "awaiting_decision",
            "mode": mode.as_str(),
            "decision": payload,
            "incidentReport": Value::Null,
        })
    } else if halted && !ambiguous.is_empty() {
        // F5: routing tied. Ask C9 first (when enabled and trained it decides);
        // otherwise the popup lists the tied repos.
        let decision = route_ambiguous_decision(ticket_id, &ambiguous);
        match route_decision(state, &decision, &local_decisions_from_params(params))? {
            Routed::Asked(payload) => json!({
                "status": "awaiting_decision",
                "mode": mode.as_str(),
                "decision": payload,
                "incidentReport": Value::Null,
            }),
            Routed::Auto(auto) => json!({
                "status": "auto_decided",
                "mode": mode.as_str(),
                "decision": serde_json::to_value(&decision).unwrap_or(Value::Null),
                "autoDecision": auto,
                "incidentReport": Value::Null,
            }),
        }
    } else if halted {
        // The ticket names a repo J.O.B.S does not know: nothing reached the
        // coding agent; the popup carries the proposals (files written only
        // after approval, `route/applyProposals`).
        let routing = route_state
            .borrow()
            .routing
            .clone()
            .expect("halted after routing");
        let proposals = crate::route_rpc::proposals_for(
            &routing,
            &roots.iter().map(String::as_str).collect::<Vec<_>>(),
        );
        let decision = unrouted_decision(ticket_id, &routing.unrouted, &proposals);
        let payload = persist_decision(state, &decision)?;
        json!({
            "status": "awaiting_decision",
            "mode": mode.as_str(),
            "decision": payload,
            "proposals": proposals,
            "incidentReport": Value::Null,
        })
    } else if let Some(repo) = local_handoff.borrow().clone() {
        // Expose Mechanism: repos.json says this repo's code is written by the local
        // developer agent (E2). The coding agent was never assigned; the extension
        // hands the ticket to E2, which proposes edits a person reviews.
        json!({
            "status": "local_developer",
            "mode": mode.as_str(),
            "repo": repo,
            "ticketId": ticket_id,
            "incidentReport": Value::Null,
        })
    } else {
        match run.outcome {
            GateOutcome::Resolved(outcome) => {
                let incident_report = match budget_stop
                    .as_ref()
                    .and_then(|b| b["incidentReport"].as_str())
                {
                    Some(path) => Some(std::path::PathBuf::from(path)),
                    None => write_dev_report_with_known(
                        &incident_reports_dir(storage_path),
                        &steps,
                        &outcome,
                        Some(mode),
                        known,
                    )
                    .and_then(|result| result.ok()),
                };
                resolved_json(mode, &outcome, incident_report.as_deref())
            }
            GateOutcome::AwaitingDecision(decision) => {
                // C9 hookup: ask the local model first (off unless the
                // extension sent `localDecisions.enabled`); on `Ask` this is
                // `persist_decision` exactly as before.
                match route_decision(state, &decision, &local_decisions_from_params(params))? {
                    Routed::Asked(payload) => json!({
                        "status": "awaiting_decision",
                        "mode": mode.as_str(),
                        "decision": payload,
                        "incidentReport": Value::Null,
                    }),
                    Routed::Auto(auto) => json!({
                        "status": "auto_decided",
                        "mode": mode.as_str(),
                        "decision": serde_json::to_value(&decision).unwrap_or(Value::Null),
                        "autoDecision": auto,
                        "incidentReport": Value::Null,
                    }),
                }
            }
        }
    };
    if route_config.is_some() {
        let st = route_state.borrow();
        answer["routing"] = json!({
            "routing": st.routing,
            "repos": repo_results,
            "planError": st.plan_error,
            "planNotes": plan_notes,
            "plan": load_plan(storage_path, ticket_id).ok().flatten().map(|p| p.to_json()),
        });
    }
    answer["budgetStop"] = budget_stop.unwrap_or(Value::Null);
    answer["contextCap"] = cap_note.unwrap_or(Value::Null);
    answer["tracePath"] = trace_path.map_or(Value::Null, Value::String);
    Ok(answer)
}

/// Expose Mechanism: honours a repo's `codeWrittenBy: "local"` in `repos.json`.
/// For such a repo `assign` never reaches the coding agent: it records the repo
/// and stops this pipeline there (the plan, the mode gate and every other guard
/// ran before this point); the run's answer then asks the extension to hand the
/// ticket to the local developer agent. Every other repo goes straight through.
struct LocalAwareAgent<'h, A: CodingAgent> {
    inner: A,
    handoff: &'h RefCell<Option<String>>,
    /// `jobs.dev.codeWrittenBy` for a repo with no `repos.json` entry. J1: `local` unless the
    /// extension sends `coding-agent` (the hosted agent is opt-in, behind the capability probe).
    default_local: bool,
}

impl<A: CodingAgent> CodingAgent for LocalAwareAgent<'_, A> {
    fn assign(
        &self,
        ticket: &Ticket,
        plan: &jobs_pipeline::dev::Plan,
    ) -> Result<AgentHandle, CodingAgentError> {
        let local = jobs_expose::registry::repos_config()
            .and_then(|c| c.find(&ticket.repo).cloned())
            .map_or(self.default_local, |e| {
                e.code_written_by == jobs_expose::config::WRITTEN_BY_LOCAL
            });
        if local {
            *self.handoff.borrow_mut() = Some(ticket.repo.clone());
            return Err(CodingAgentError(format!(
                "{} is written locally (repos.json or jobs.dev.codeWrittenBy): handed to the local developer agent, the coding agent was not assigned",
                ticket.repo
            )));
        }
        self.inner.assign(ticket, plan)
    }

    fn poll(&self, handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        self.inner.poll(handle)
    }
}

/// `codeWrittenBy` param (`jobs.dev.codeWrittenBy`): only an explicit `coding-agent` opts out of local.
fn default_written_locally(params: &Value) -> bool {
    params.get("codeWrittenBy").and_then(Value::as_str)
        != Some(jobs_expose::config::WRITTEN_BY_CODING_AGENT)
}

/// Clears the per-repo model context when a live run ends, however it ends.
struct RepoScope;
impl Drop for RepoScope {
    fn drop(&mut self) {
        jobs_expose::set_repo(None);
    }
}

fn route_config_from_params(params: &Value) -> Option<RouteConfig> {
    let base: Option<RouteConfig> = params
        .get("routeConfig")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    // Expose Mechanism: an exposed repos.json, when it lists repos, replaces the setting.
    let config = crate::expose_rpc::effective_route_config(base)?;
    (!config.repos.is_empty()).then_some(config)
}

/// What the routing decided at the ticket's first fetch, shared between the
/// ticket source (which decides) and the run loop (which acts on it).
#[derive(Default)]
struct RouteRun {
    decided: bool,
    routing: Option<Routing>,
    plan_error: Option<String>,
    /// More than one route: the repos in landing order, and which one the
    /// ticket source currently scopes the ticket to.
    multi: Vec<String>,
    scope: Option<usize>,
    /// A single routed repo (the plan still tracks it).
    single: Option<String>,
    /// The ticket names a repo outside the config: the run stops here.
    halted: bool,
    /// F5: routing tied between these repos; the run stops and a `route_ambiguous` decision is raised.
    ambiguous: Vec<String>,
    /// J15: nothing routed (no repo named, no rule fired, no default). A run with no repo is not a usable run:
    /// it stops here and raises a decision, and nothing is saved as done.
    nothing_routed: bool,
}

impl RouteRun {
    /// Why a halted run stopped, for the ticket source's error.
    fn halt_reason(&self) -> &'static str {
        if self.nothing_routed {
            NOTHING_ROUTED_REASON
        } else if self.ambiguous.is_empty() {
            UNROUTED_REASON
        } else {
            AMBIGUOUS_REASON
        }
    }
}

impl RouteRun {
    /// The repos to run, in order (one entry for a single route, none when
    /// nothing routed).
    fn order(&self) -> Vec<String> {
        if !self.multi.is_empty() {
            self.multi.clone()
        } else {
            self.single.iter().cloned().collect()
        }
    }
}

const UNROUTED_REASON: &str = "the ticket names a repo that is not in jobs.routing.repos";
const AMBIGUOUS_REASON: &str = "routing is tied between repos; a decision is waiting";
const NOTHING_ROUTED_REASON: &str = "no repo was routed for the ticket; a decision is waiting";

/// The ticket source the pipeline fetches through. Without a route config it
/// is the plain remote source. With one, the first fetch routes the ticket
/// (`route_and_plan`) and every fetch returns the ticket aimed at the repo
/// being run, with the other repos' files un-quoted so the plan's planned
/// files are this repo's own.
struct RoutingSource<'c, 'l, 'a> {
    inner: RemoteTicketSource<'l, 'a>,
    config: Option<&'c RouteConfig>,
    storage: &'c str,
    state: &'c RefCell<RouteRun>,
    /// Set once a repo set to `local` reached the assign step; later fetches fail
    /// fast so the gate's retry does not ask the model again.
    handoff: &'c RefCell<Option<String>>,
}

impl TicketSource for RoutingSource<'_, '_, '_> {
    fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
        if self.handoff.borrow().is_some() {
            return Err(TicketSourceError(
                "handed to the local developer agent".to_string(),
            ));
        }
        let ticket = self.fetch_routed(ticket_id)?;
        // Expose Mechanism: model calls for this repo may use its own model (repos.json).
        if !ticket.repo.is_empty() {
            jobs_expose::set_repo(Some(&ticket.repo));
        }
        Ok(ticket)
    }
}

impl RoutingSource<'_, '_, '_> {
    fn fetch_routed(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
        let mut ticket = self.inner.fetch(ticket_id)?;
        let Some(config) = self.config else {
            return Ok(ticket);
        };
        let mut st = self.state.borrow_mut();
        if st.halted {
            return Err(TicketSourceError(st.halt_reason().to_string()));
        }
        if !st.decided {
            st.decided = true;
            let rt = RouteTicket {
                id: ticket.id.clone(),
                title: ticket.title.clone(),
                description: ticket.description.clone(),
                labels: ticket.labels.clone(),
            };
            match crate::route_rpc::route_and_plan(config, &rt, Some(self.storage)) {
                Ok((mut routing, mut plan, mut plan_error, _)) => {
                    let mut tied = jobs_route::tied_top(config, &routing);
                    // F5: a tie already answered (human or C9) re-aims the run.
                    if let Some(chosen) =
                        crate::route_rpc::chosen_route(self.storage, &ticket.id, &tied)
                    {
                        match crate::route_rpc::apply_route_choice(
                            config,
                            &mut routing,
                            &chosen,
                            self.storage,
                            &ticket.id,
                        ) {
                            Ok((p, e)) => {
                                plan = p;
                                plan_error = e;
                            }
                            Err(e) => plan_error = Some(e.message),
                        }
                        tied = Vec::new();
                    }
                    st.plan_error = plan_error;
                    if !routing.unrouted.is_empty() {
                        st.halted = true;
                    } else if !tied.is_empty() {
                        st.ambiguous = tied;
                        st.halted = true;
                    } else if routing.routes.is_empty() {
                        st.nothing_routed = true;
                        st.halted = true;
                    } else if routing.routes.len() == 1 {
                        st.single = Some(routing.routes[0].repo.clone());
                    } else if routing.routes.len() > 1 {
                        if let Some(p) = &plan {
                            st.multi = p
                                .milestones
                                .iter()
                                .filter(|m| m.id.ends_with(":implement"))
                                .filter_map(|m| m.repo.clone())
                                .collect();
                            st.scope = Some(0);
                        }
                    }
                    st.routing = Some(routing);
                }
                Err(e) => st.plan_error = Some(e.message),
            }
            if st.halted {
                return Err(TicketSourceError(st.halt_reason().to_string()));
            }
        }
        let Some(routing) = st.routing.as_ref() else {
            return Ok(ticket);
        };
        let target = match st.scope {
            Some(i) => st.multi.get(i).cloned(),
            None => st.single.clone(),
        };
        if let Some(repo) = target {
            if st.scope.is_some() {
                let own: Vec<&String> = routing
                    .routes
                    .iter()
                    .filter(|r| r.repo == repo)
                    .flat_map(|r| r.files.iter())
                    .collect();
                let all: Vec<&String> =
                    routing.routes.iter().flat_map(|r| r.files.iter()).collect();
                for file in all.into_iter().filter(|f| !own.contains(f)) {
                    ticket.description = ticket
                        .description
                        .replace(&format!("`{file}`"), file.as_str());
                }
            }
            ticket.repo = repo;
        }
        Ok(ticket)
    }
}

fn milestone(repo: &str, step: &str) -> String {
    jobs_route::milestones::milestone_id(repo, step)
}

/// C3: the repo's run begins. A milestone already started or passed in an
/// earlier run is a re-plan (`reopen` with a reason), then `Plan::start`.
fn plan_begin(storage: &str, ticket: &str, repo: &str, notes: &mut Vec<String>) {
    let Ok(Some(mut plan)) = load_plan(storage, ticket) else {
        return;
    };
    let id = milestone(repo, "implement");
    if plan
        .get(&id)
        .is_some_and(|m| matches!(m.state, State::InProgress | State::Passed))
    {
        if let Err(e) = plan.reopen(&id, &format!("{ticket}: re-run in {repo}, re-planned")) {
            notes.push(e.to_string());
        }
    }
    if let Err(e) = plan.start(&id, &format!("{ticket}: run began in {repo}")) {
        notes.push(e.to_string());
    }
    if let Err(e) = save_plan(storage, ticket, &plan) {
        notes.push(e.message);
    }
}

/// C3: the repo's run verified against git (planned files, commits, secret
/// scan, PR): Implement, Test and PR are each started then passed.
fn plan_verified(storage: &str, ticket: &str, repo: &str, notes: &mut Vec<String>) {
    let Ok(Some(mut plan)) = load_plan(storage, ticket) else {
        return;
    };
    let reason = format!("{ticket}: {repo} verified against git");
    for (i, step) in ["implement", "test", "pr"].into_iter().enumerate() {
        let id = milestone(repo, step);
        if i > 0 {
            if let Err(e) = plan.start(&id, &reason) {
                notes.push(e.to_string());
                continue;
            }
        }
        if let Err(e) = plan.pass(&id, &reason) {
            notes.push(e.to_string());
        }
    }
    if let Err(e) = save_plan(storage, ticket, &plan) {
        notes.push(e.message);
    }
}

/// F5: the id carries the tied repos so the ledger row says what was asked.
pub fn route_ambiguous_decision(ticket_id: &str, tied: &[String]) -> Decision {
    // A decision has exactly three options: the first tied repos, then Park
    // when fewer than three tie. The full list is in the context text.
    let repo_option = |repo: &str, c: f64, rec: bool| {
        DecisionOption::new(repo, c, rec, DecisionAction::RouteToRepo)
    };
    let third = match tied.get(2) {
        Some(r) => repo_option(r, 0.20, false),
        None => DecisionOption::new("Park the ticket", 0.20, false, DecisionAction::Park),
    };
    Decision::build(
        format!("{ticket_id}:route_ambiguous:{}", tied.join(",")),
        ticket_id.to_string(),
        DecisionKind::RouteAmbiguous,
        format!("{ticket_id} fits {} repos equally well. Which one?", tied.len()),
        format!(
            "Nothing was sent to the coding agent. Routing tied between: {}. Pick the repo and run the ticket again: it is then routed to that repo (or add a `repo:` label or a routing rule so it does not tie).",
            tied.join(", ")
        ),
        [
            repo_option(&tied[0], 0.45, true),
            repo_option(&tied[1], 0.35, false),
            third,
        ],
    )
    .expect("a route-ambiguous decision is not a SensitiveTicket decision")
}

/// J15: no repo was routed. The run never reached the coding agent and nothing was saved as done.
fn nothing_routed_decision(ticket_id: &str) -> Decision {
    Decision::build(
        crate::route_rpc::unrouted_decision_id(ticket_id, &[]),
        ticket_id.to_string(),
        DecisionKind::UnroutedRepo,
        format!("{ticket_id} routed to no repo. Which repo does it belong to?"),
        "Nothing was sent to the coding agent and nothing was saved as done. No repo is named in the ticket, no routing rule fired and there is no default repo. Name the repo in the ticket (`repo: <owner>/<name>`) or add it to jobs.routing.repos, then run the ticket again: it is routed from scratch.".to_string(),
        [
            DecisionOption::new(
                "I will name the repo, then run it again",
                0.55,
                false,
                DecisionAction::TakeOver,
            ),
            DecisionOption::new("Park the ticket", 0.30, false, DecisionAction::Park),
            DecisionOption::new(
                "Take this one over yourself",
                0.15,
                false,
                DecisionAction::TakeOver,
            ),
        ],
    )
    .expect("a nothing-routed decision is not a SensitiveTicket decision")
}

fn unrouted_decision(ticket_id: &str, unrouted: &[String], proposals: &[Value]) -> Decision {
    let found: Vec<String> = proposals
        .iter()
        .map(|p| {
            let probe = &p["probe"];
            format!(
                "{}: {}",
                probe["repo"].as_str().unwrap_or("?"),
                if probe["exists"] == json!(true) {
                    format!(
                        "found locally ({})",
                        p["proposal"]["description"].as_str().unwrap_or("")
                    )
                } else {
                    "not found next to this workspace".to_string()
                }
            )
        })
        .collect();
    Decision::build(
        crate::route_rpc::unrouted_decision_id(ticket_id, unrouted),
        ticket_id.to_string(),
        DecisionKind::UnroutedRepo,
        format!(
            "{ticket_id} names {} repo(s) J.O.B.S does not know: {}. Set them up?",
            unrouted.len(),
            unrouted.join(", ")
        ),
        format!(
            "Nothing was sent to the coding agent. {} Add each repo to jobs.routing.repos, then run the ticket again.",
            found.join("; ")
        ),
        [
            DecisionOption::new(
                crate::route_rpc::WRITE_LABEL,
                0.50,
                true,
                DecisionAction::WriteRepoProposal,
            ),
            DecisionOption::new(
                "I will set the repo up myself",
                0.30,
                false,
                DecisionAction::TakeOver,
            ),
            DecisionOption::new("Park the ticket", 0.20, false, DecisionAction::Park),
        ],
    )
    .expect("an unrouted-repo decision is not a SensitiveTicket decision")
}

fn resolved_json(mode: Mode, outcome: &PipelineOutcome, report: Option<&Path>) -> Value {
    json!({
        "status": "resolved",
        "mode": mode.as_str(),
        "outcome": outcome_to_json(outcome),
        "incidentReport": report.map(|p| p.to_string_lossy().to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decision_rpc::new_state;
    use jobs_bridge::BridgeError;
    use jobs_core::live_ports::testing::FakeOutbound;
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::rc::Rc;

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("jobs-live-rpc-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        scratch_register(dir)
    }

    fn init_state(dir: &Path) -> SharedState {
        let state = new_state();
        // `decision/init` through the real dispatcher, so the pending store
        // is opened exactly as production opens it.
        let mut d = crate::decision_rpc::dispatch_with_state(state.clone(), KillSwitch::new());
        d(
            "decision/init",
            &json!({"storagePath": dir.to_string_lossy()}),
        )
        .unwrap()
        .unwrap();
        state
    }

    fn params(dir: &Path, ticket: &str) -> Value {
        // These tests pin the hosted coding-agent path, which is opt-in (J1: the default is local).
        json!({"ticket_id": ticket, "storagePath": dir.to_string_lossy(), "codeWrittenBy": "coding-agent"})
    }

    /// The happy shell: a ticket that names two files, an agent that reports
    /// a PR on the second poll, and a git state that matches it exactly.
    fn happy_shell(
        polls: Rc<RefCell<u32>>,
    ) -> impl FnMut(&str, &Value) -> Result<Value, BridgeError> {
        move |method, _params| match method {
            "ticket/get" => Ok(json!({
                "id": "ABC-1", "title": "Add health", "repo": "o/r",
                "description": "Add `src/health.rs` and test `tests/health_test.rs`."
            })),
            "model/request" => {
                Ok(json!({"text": "Confirmed scope: `src/health.rs`, `tests/health_test.rs`."}))
            }
            "agent/assign" => Ok(json!({"handle": "o/r#7"})),
            "agent/poll" => {
                *polls.borrow_mut() += 1;
                if *polls.borrow() < 2 {
                    Ok(json!({"status": "pending"}))
                } else {
                    Ok(
                        json!({"status": "pr_opened", "pr_url": "https://example.invalid/pr/1", "branch": "copilot/fix"}),
                    )
                }
            }
            "git/branchExists" => Ok(json!({"exists": true})),
            "git/commits" => Ok(json!({"commits": ["a1 add health"]})),
            "git/diffFiles" => Ok(json!({"files": ["src/health.rs", "tests/health_test.rs"]})),
            "git/diffContent" => Ok(json!({"content": "+fn health() {}"})),
            other => panic!("unexpected outbound method {other}"),
        }
    }

    #[test]
    fn a_live_run_drives_the_ports_in_pipeline_order_to_a_verified_pr() {
        let dir = temp_dir("happy");
        let state = init_state(&dir);
        let polls = Rc::new(RefCell::new(0));
        let mut out = FakeOutbound::new(happy_shell(polls.clone()));
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "resolved");
        assert_eq!(result["outcome"]["status"], "verified");
        assert_eq!(result["outcome"]["pr_url"], "https://example.invalid/pr/1");
        let order: Vec<&str> = out.calls.iter().map(|(m, _)| m.as_str()).collect();
        // Fetched twice: once by the gate (for its step record), once by the run.
        assert_eq!(
            order,
            [
                "ticket/get",
                "ticket/get",
                "model/request",
                "agent/assign",
                "agent/poll",
                "agent/poll",
                "git/branchExists",
                "git/commits",
                "git/diffFiles",
                "git/diffContent",
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_oversized_ticket_is_capped_on_a_live_run_and_the_cap_note_is_set() {
        let dir = temp_dir("cap");
        let state = init_state(&dir);
        let big = format!(
            "Add `src/health.rs` and test `tests/health_test.rs`. {}",
            "filler text ".repeat(20_000)
        );
        let seen = Rc::new(RefCell::new(0usize));
        let seen_in = seen.clone();
        let mut out = FakeOutbound::new(move |method, p| match method {
            "ticket/get" => Ok(json!({
                "id": "ABC-1", "title": "Add health", "repo": "o/r", "description": big
            })),
            "model/request" => {
                *seen_in.borrow_mut() = p.to_string().len();
                Ok(json!({"text": "Confirmed scope: `src/health.rs`, `tests/health_test.rs`."}))
            }
            "agent/assign" => Ok(json!({"handle": "o/r#7"})),
            "agent/poll" => Ok(
                json!({"status": "pr_opened", "pr_url": "https://example.invalid/pr/1", "branch": "copilot/fix"}),
            ),
            "git/branchExists" => Ok(json!({"exists": true})),
            "git/commits" => Ok(json!({"commits": ["a1 add health"]})),
            "git/diffFiles" => Ok(json!({"files": ["src/health.rs", "tests/health_test.rs"]})),
            "git/diffContent" => Ok(json!({"content": "+fn health() {}"})),
            other => panic!("unexpected outbound method {other}"),
        });
        let mut p = params(&dir, "ABC-1");
        p["maxContextChars"] = json!(6_000);
        let result = handle_run_live(&state, &p, &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["outcome"]["status"], "verified", "{result}");
        let note = &result["contextCap"];
        assert_eq!(note["trimmedCalls"], 1, "{result}");
        assert!(note["largestSentChars"].as_u64().unwrap() <= 6_000);
        assert!(Path::new(note["scratchpad"].as_str().unwrap()).is_file());
        assert!(
            *seen.borrow() < 8_000,
            "the model saw {} chars",
            seen.borrow()
        );
        // And a run with an ordinary ticket reports no cap note.
        let mut out = FakeOutbound::new(happy_shell(Rc::new(RefCell::new(0))));
        let ok =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(ok["contextCap"], Value::Null);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn route_params(dir: &Path, ticket: &str) -> Value {
        let mut p = params(dir, ticket);
        p["routeConfig"] = json!({"repos": [
            {"name": "acme/api", "pathPrefixes": ["api/"], "dependsOn": ["acme/lib"]},
            {"name": "acme/lib", "pathPrefixes": ["lib/"]},
        ]});
        p
    }

    /// A two-repo shell: each repo's agent opens a PR whose diff is exactly
    /// that repo's own file. `fail_repo` makes that repo's agent fail.
    fn two_repo_shell(
        fail_repo: Option<&'static str>,
    ) -> impl FnMut(&str, &Value) -> Result<Value, BridgeError> {
        move |method, p| {
            let repo = || p["repo"].as_str().unwrap_or("").to_string();
            match method {
                "ticket/get" => Ok(json!({
                    "id": "ABC-1", "title": "Change both", "repo": "o/workspace",
                    "description": "Edit `api/a.rs` and `lib/b.rs`."
                })),
                "model/request" => Ok(json!({"text": "Confirmed."})),
                "agent/assign" => Ok(json!({"handle": p["ticket"]["repo"]})),
                "agent/poll" => {
                    let handle = p["handle"].as_str().unwrap().to_string();
                    if fail_repo == Some(handle.as_str()) {
                        Ok(json!({"status": "failed", "reason": "agent gave up"}))
                    } else {
                        Ok(json!({
                            "status": "pr_opened",
                            "pr_url": format!("https://example.invalid/{handle}/pr/1"),
                            "branch": "copilot/fix"
                        }))
                    }
                }
                "git/branchExists" => Ok(json!({"exists": true})),
                "git/commits" => Ok(json!({"commits": ["a1 change"]})),
                "git/diffFiles" => Ok(json!({
                    "files": [if repo() == "acme/lib" { "lib/b.rs" } else { "api/a.rs" }]
                })),
                "git/diffContent" => Ok(json!({"content": "+fn x() {}"})),
                other => panic!("unexpected outbound method {other}"),
            }
        }
    }

    /// Expose Mechanism: load a throwaway exposed folder whose `repos.json` marks
    /// `local_repos` as written by the local developer agent (E2).
    fn expose_with_local(
        name: &str,
        local_repos: &[&str],
    ) -> (PathBuf, jobs_expose::folder::Paths) {
        let home = temp_dir(name);
        let paths = jobs_expose::folder::Paths::for_home(&home);
        let entry = |n: &str, prefix: &str, deps: &[&str]| jobs_expose::RepoEntry {
            name: n.to_string(),
            path_prefixes: vec![prefix.to_string()],
            depends_on: deps.iter().map(|d| d.to_string()).collect(),
            code_written_by: if local_repos.contains(&n) {
                jobs_expose::config::WRITTEN_BY_LOCAL.to_string()
            } else {
                jobs_expose::config::WRITTEN_BY_CODING_AGENT.to_string()
            },
            ..Default::default()
        };
        jobs_expose::folder::export(
            &paths,
            &jobs_expose::folder::ExportInput {
                version: "0.0.1".into(),
                repos: jobs_expose::ReposConfig {
                    default_repo: None,
                    repos: vec![
                        entry("acme/api", "api/", &["acme/lib"]),
                        entry("acme/lib", "lib/", &[]),
                    ],
                },
                profiles: Vec::new(),
            },
        )
        .unwrap();
        let report = jobs_expose::folder::load(&paths, true);
        assert!(report.warnings.is_empty(), "{:?}", report.warnings);
        (home, paths)
    }

    #[test]
    fn a_repo_set_to_local_in_repos_json_goes_to_the_local_developer_agent_with_no_coding_agent_assign(
    ) {
        let dir = temp_dir("local-first");
        let (home, _paths) = expose_with_local("local-first-home", &["acme/lib"]);
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(two_repo_shell(None));
        // No routeConfig param at all: the exposed repos.json is the source of truth.
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "local_developer", "{result}");
        assert_eq!(result["repo"], "acme/lib");
        assert_eq!(result["incidentReport"], Value::Null);
        let assigns = out.calls.iter().filter(|c| c.0 == "agent/assign").count();
        assert_eq!(
            assigns, 0,
            "the coding agent must not be assigned: {:?}",
            out.calls
        );
        assert_eq!(
            out.calls.iter().filter(|c| c.0 == "model/request").count(),
            1,
            "the retry must not ask the model again"
        );
        jobs_expose::registry::clear();
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn in_a_two_repo_run_only_the_local_repo_skips_the_coding_agent() {
        let dir = temp_dir("local-second");
        let (home, _paths) = expose_with_local("local-second-home", &["acme/api"]);
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(two_repo_shell(None));
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "local_developer", "{result}");
        assert_eq!(result["repo"], "acme/api");
        let assigned: Vec<String> = out
            .calls
            .iter()
            .filter(|(m, _)| m == "agent/assign")
            .map(|(_, p)| p["ticket"]["repo"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            assigned,
            ["acme/lib"],
            "lib (coding agent) ran, api (local) did not"
        );
        jobs_expose::registry::clear();
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn with_no_setting_and_no_repos_json_entry_a_run_is_written_locally() {
        // J1: the default is local; the coding agent needs an explicit `codeWrittenBy: "coding-agent"`.
        let dir = temp_dir("default-local");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(happy_shell(Rc::new(RefCell::new(0))));
        let p = json!({"ticket_id": "ABC-1", "storagePath": dir.to_string_lossy()});
        let result = handle_run_live(&state, &p, &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "local_developer", "{result}");
        assert_eq!(result["ticketId"], "ABC-1");
        assert_eq!(
            out.calls.iter().filter(|c| c.0 == "agent/assign").count(),
            0
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_copilot_actor_on_the_host_raises_a_decision_offering_the_local_developer_agent() {
        let dir = temp_dir("no-actor");
        let state = init_state(&dir);
        let assigns = Rc::new(RefCell::new(0));
        let seen = assigns.clone();
        let mut out = FakeOutbound::new(move |method, _| match method {
            "ticket/get" => Ok(json!({"id":"ABC-1","title":"t","description":"d","repo":"o/r"})),
            "model/request" => Ok(json!({"text":"ok"})),
            "agent/assign" => {
                *seen.borrow_mut() += 1;
                Err(BridgeError::RemoteError(RpcErrorObject::new(
                    -32603,
                    "no coding agent: <host> offers no copilot actor for widget-app",
                )))
            }
            other => panic!("unexpected {other}"),
        });
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "awaiting_decision", "{result}");
        assert_eq!(
            result["incidentReport"],
            Value::Null,
            "a decision, not a raw failure"
        );
        assert_eq!(result["decision"]["kind"], "no_coding_agent");
        assert_eq!(
            result["decision"]["options"][0]["label"],
            "Use the local developer agent"
        );
        assert_eq!(
            result["decision"]["options"][0]["action"],
            "use_local_developer"
        );
        assert_eq!(
            *assigns.borrow(),
            1,
            "no second attempt against the same host"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn with_expose_off_a_local_setting_has_no_effect_and_the_coding_agent_is_assigned() {
        let dir = temp_dir("local-off");
        let (home, paths) = expose_with_local("local-off-home", &["acme/lib"]);
        jobs_expose::folder::load(&paths, false); // jobs.expose.enabled = false
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(two_repo_shell(None));
        let result = handle_run_live(
            &state,
            &route_params(&dir, "ABC-1"),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_ne!(result["status"], "local_developer", "{result}");
        assert_eq!(
            out.calls.iter().filter(|c| c.0 == "agent/assign").count(),
            2
        );
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_two_repo_ticket_runs_in_dependency_order_and_the_plan_shows_both_repos_passed() {
        let dir = temp_dir("two-repo");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(two_repo_shell(None));
        let result = handle_run_live(
            &state,
            &route_params(&dir, "ABC-1"),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(result["outcome"]["status"], "verified", "{result}");
        let assigned: Vec<String> = out
            .calls
            .iter()
            .filter(|(m, _)| m == "agent/assign")
            .map(|(_, p)| p["ticket"]["repo"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(assigned, ["acme/lib", "acme/api"], "dependency order");
        let plan = crate::plan_rpc::load_plan(&dir.to_string_lossy(), "ABC-1")
            .unwrap()
            .expect("the living plan was saved");
        assert_eq!(plan.milestones.len(), 6);
        assert!(plan
            .milestones
            .iter()
            .all(|m| m.state == jobs_plan::State::Passed));
        // History: the library's PR passed before the api's implement started.
        let at = |change: &str| {
            plan.history
                .iter()
                .position(|h| h.change == change)
                .unwrap_or_else(|| panic!("no history entry '{change}'"))
        };
        assert!(at("start acme/lib:implement") < at("pass acme/lib:pr"));
        assert!(at("pass acme/lib:pr") < at("start acme/api:implement"));
        assert!(at("start acme/api:implement") < at("pass acme/api:pr"));
        assert_eq!(result["routing"]["repos"].as_array().unwrap().len(), 2);
        assert_eq!(result["routing"]["planNotes"], json!([]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_exposed_repo_mapping_routes_the_run_and_each_repos_model_is_used_for_its_calls() {
        use jobs_expose::config::{RepoEntry, ReposConfig};
        use jobs_expose::folder::{export, load, ExportInput, Paths};
        let dir = temp_dir("expose-route");
        let home = temp_dir("expose-route-home");
        let paths = Paths::for_home(&home);
        let entry = |name: &str, prefix: &str, deps: &[&str], model: &str| RepoEntry {
            name: name.into(),
            path_prefixes: vec![prefix.into()],
            depends_on: deps.iter().map(|d| d.to_string()).collect(),
            model: Some(model.into()),
            // This test pins the hosted coding-agent path, which is opt-in (J1: the default is local).
            code_written_by: jobs_expose::config::WRITTEN_BY_CODING_AGENT.into(),
            ..RepoEntry::default()
        };
        export(
            &paths,
            &ExportInput {
                version: "1".into(),
                repos: ReposConfig {
                    default_repo: None,
                    repos: vec![
                        entry("acme/api", "api/", &["acme/lib"], "api-model"),
                        entry("acme/lib", "lib/", &[], "lib-model"),
                    ],
                },
                profiles: vec![],
            },
        )
        .unwrap();
        load(&paths, true);
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(two_repo_shell(None));
        // No routeConfig in the params: the exposed repos.json alone routes the ticket.
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["outcome"]["status"], "verified", "{result}");
        let assigned: Vec<String> = out
            .calls
            .iter()
            .filter(|(m, _)| m == "agent/assign")
            .map(|(_, p)| p["ticket"]["repo"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(assigned, ["acme/lib", "acme/api"]);
        let mut models: Vec<String> = Vec::new();
        for (m, p) in &out.calls {
            if m == "model/request" {
                let used = p["model"].as_str().unwrap_or("(users pick)").to_string();
                if models.last() != Some(&used) {
                    models.push(used);
                }
            }
        }
        assert_eq!(models, ["lib-model", "api-model"], "{:?}", out.calls);
        jobs_expose::registry::clear();
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_first_repo_stops_the_chain_and_leaves_the_downstream_repo_unstarted() {
        let dir = temp_dir("two-repo-fail");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(two_repo_shell(Some("acme/lib")));
        let result = handle_run_live(
            &state,
            &route_params(&dir, "ABC-1"),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_ne!(result["outcome"]["status"], "verified", "{result}");
        assert!(out
            .calls
            .iter()
            .filter(|(m, _)| m == "agent/assign")
            .all(|(_, p)| p["ticket"]["repo"] == "acme/lib"));
        let plan = crate::plan_rpc::load_plan(&dir.to_string_lossy(), "ABC-1")
            .unwrap()
            .unwrap();
        let state_of = |id: &str| plan.get(id).unwrap().state;
        assert_eq!(state_of("acme/lib:implement"), jobs_plan::State::InProgress);
        assert_eq!(state_of("acme/api:implement"), jobs_plan::State::Unstarted);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rerun_of_a_passed_repo_is_a_replan_with_a_reopen() {
        let dir = temp_dir("replan");
        let state = init_state(&dir);
        for _ in 0..2 {
            let mut out = FakeOutbound::new(two_repo_shell(None));
            let r = handle_run_live(
                &state,
                &route_params(&dir, "ABC-1"),
                &KillSwitch::new(),
                &mut out,
            )
            .unwrap();
            assert_eq!(r["outcome"]["status"], "verified", "{r}");
        }
        let plan = crate::plan_rpc::load_plan(&dir.to_string_lossy(), "ABC-1")
            .unwrap()
            .unwrap();
        assert!(plan
            .history
            .iter()
            .any(|h| h.change == "reopen acme/lib:implement"));
        assert!(plan
            .milestones
            .iter()
            .all(|m| m.state == jobs_plan::State::Passed));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn tie_params(dir: &Path, ticket: &str, local: bool) -> Value {
        let mut p = params(dir, ticket);
        p["routeConfig"] = json!({"repos": [
            {"name": "acme/api", "keywords": ["checkout"]},
            {"name": "acme/web", "keywords": ["checkout"]},
        ]});
        if local {
            p["localDecisions"] = json!({"enabled": true});
        }
        p
    }

    fn tie_shell() -> impl FnMut(&str, &Value) -> Result<Value, BridgeError> {
        |method, _| match method {
            "ticket/get" => Ok(json!({
                "id": "ABC-1", "title": "Fix checkout", "repo": "o/r",
                "description": "The checkout page is slow."
            })),
            other => panic!("a tied ticket must not reach '{other}'"),
        }
    }

    #[test]
    fn a_routing_tie_raises_a_route_ambiguous_decision_with_the_tied_repos_as_options() {
        let dir = temp_dir("tie-ask");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(tie_shell());
        let result = handle_run_live(
            &state,
            &tie_params(&dir, "ABC-1", false),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(result["status"], "awaiting_decision", "{result}");
        assert_eq!(result["decision"]["kind"], "route_ambiguous");
        assert_eq!(result["decision"]["options"][0]["label"], "acme/api");
        assert_eq!(result["decision"]["options"][1]["label"], "acme/web");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_trained_ledger_with_the_setting_on_auto_decides_a_routing_tie() {
        let dir = temp_dir("tie-auto");
        std::fs::create_dir_all(&dir).unwrap();
        let mut text = String::new();
        for i in 0..900 {
            let row = json!({
                "id": format!("fx{i}"), "ticket_id": format!("T-{i}"), "kind": "decision",
                "features": {"decision_kind": "route_ambiguous"},
                "options": [
                    {"label": "acme/api", "confidence": 0.45},
                    {"label": "acme/web", "confidence": 0.35},
                    {"label": "Park the ticket", "confidence": 0.20},
                ],
                "choice": "option:1", "outcome": "failed", "at": i,
            });
            text.push_str(&format!(
                "{row}
"
            ));
        }
        std::fs::write(dir.join("decision-ledger.jsonl"), text).unwrap();
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(tie_shell());
        let result = handle_run_live(
            &state,
            &tie_params(&dir, "ABC-1", true),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(result["status"], "auto_decided", "{result}");
        assert_eq!(result["autoDecision"]["option"], "acme/api");
        // Setting off: the same trained ledger (no answer for this ticket in
        // it) still asks.
        let dir_off = temp_dir("tie-auto-off");
        std::fs::create_dir_all(&dir_off).unwrap();
        std::fs::copy(
            dir.join("decision-ledger.jsonl"),
            dir_off.join("decision-ledger.jsonl"),
        )
        .unwrap();
        let rows = std::fs::read_to_string(dir_off.join("decision-ledger.jsonl")).unwrap();
        let rows: String = rows
            .lines()
            .filter(|l| !l.contains("\"model:"))
            .map(|l| {
                format!(
                    "{l}
"
                )
            })
            .collect();
        std::fs::write(dir_off.join("decision-ledger.jsonl"), rows).unwrap();
        let state = init_state(&dir_off);
        let dir_run = dir_off.clone();
        let mut out = FakeOutbound::new(tie_shell());
        let off = handle_run_live(
            &state,
            &tie_params(&dir_run, "ABC-1", false),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(off["status"], "awaiting_decision", "{off}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// After a tie is answered the run must route to the chosen repo: the
    /// coding agent is assigned there and the plan lists only that repo.
    fn rerun_after_tie_targets(dir: &Path, state: &SharedState, repo: &str) {
        let mut out = FakeOutbound::new(|method, _| match method {
            "ticket/get" => Ok(json!({
                "id": "ABC-1", "title": "Fix checkout", "repo": "o/r",
                "description": "The checkout page is slow."
            })),
            "model/request" => Ok(json!({"text": "Confirmed."})),
            "agent/assign" => Ok(json!({"handle": "h1"})),
            "agent/poll" => Ok(json!({"status": "failed", "reason": "stop here"})),
            _ => Ok(json!({})),
        });
        let result = handle_run_live(
            state,
            &tie_params(dir, "ABC-1", false),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_ne!(result["decision"]["kind"], "route_ambiguous", "{result}");
        let assigned: Vec<&Value> = out
            .calls
            .iter()
            .filter(|c| c.0 == "agent/assign")
            .map(|c| &c.1)
            .collect();
        assert!(
            !assigned.is_empty(),
            "the coding agent is assigned: {result}"
        );
        assert!(
            assigned.iter().all(|a| a["ticket"]["repo"] == repo),
            "{assigned:?}"
        );
        let plan = crate::plan_rpc::load_plan(&dir.to_string_lossy(), "ABC-1")
            .unwrap()
            .unwrap();
        let repos: Vec<_> = plan
            .milestones
            .iter()
            .filter_map(|m| m.repo.clone())
            .collect();
        assert!(
            !repos.is_empty() && repos.iter().all(|r| r == repo),
            "{repos:?}"
        );
        assert_eq!(result["routing"]["repos"][0]["repo"], repo);
    }

    #[test]
    fn answering_a_routing_tie_with_repo_b_routes_the_next_run_to_b() {
        let dir = temp_dir("tie-human");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(tie_shell());
        let asked = handle_run_live(
            &state,
            &tie_params(&dir, "ABC-1", false),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(asked["decision"]["options"][1]["action"], "route_to_repo");
        let mut d = crate::decision_rpc::dispatch_with_state(state.clone(), KillSwitch::new());
        d(
            "decision/answer",
            &json!({"id": asked["decision"]["id"],
                    "answer": {"kind": "chosen", "option": 2, "why": null}}),
        )
        .unwrap()
        .unwrap();
        rerun_after_tie_targets(&dir, &state, "acme/web");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_c9_auto_decision_on_a_routing_tie_also_routes_the_next_run() {
        let dir = temp_dir("tie-auto-route");
        std::fs::create_dir_all(&dir).unwrap();
        let mut text = String::new();
        for i in 0..900 {
            let row = json!({
                "id": format!("fx{i}"), "ticket_id": format!("T-{i}"), "kind": "decision",
                "features": {"decision_kind": "route_ambiguous"},
                "options": [
                    {"label": "acme/api", "confidence": 0.45},
                    {"label": "acme/web", "confidence": 0.35},
                    {"label": "Park the ticket", "confidence": 0.20},
                ],
                "choice": "option:1", "outcome": "failed", "at": i,
            });
            text.push_str(&format!(
                "{row}
"
            ));
        }
        std::fs::write(dir.join("decision-ledger.jsonl"), text).unwrap();
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(tie_shell());
        let auto = handle_run_live(
            &state,
            &tie_params(&dir, "ABC-1", true),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(auto["status"], "auto_decided", "{auto}");
        rerun_after_tie_targets(&dir, &state, "acme/api");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn j15_a_ticket_that_routes_to_no_repo_raises_a_decision_and_is_never_saved_as_done() {
        let dir = temp_dir("nothing-routed");
        let state = init_state(&dir);
        let gets = Rc::new(RefCell::new(0u32));
        let seen = gets.clone();
        let mut out = FakeOutbound::new(move |method, _| match method {
            "ticket/get" => {
                *seen.borrow_mut() += 1;
                Ok(json!({
                    "id": "ABC-1", "title": "Tidy the footer", "repo": "o/r",
                    "description": "Make the footer text smaller."
                }))
            }
            other => panic!("a run with no repo must not reach '{other}'"),
        });
        let p = route_params(&dir, "ABC-1");
        let result = handle_run_live(&state, &p, &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "awaiting_decision", "{result}");
        assert_eq!(result["decision"]["kind"], "unrouted_repo");
        assert!(
            result["decision"]["question"]
                .as_str()
                .unwrap_or("")
                .contains("routed to no repo"),
            "{result}"
        );
        assert_eq!(
            load_plan(dir.to_str().unwrap(), "ABC-1").unwrap(),
            None,
            "no plan is saved for a run that routed nowhere"
        );
        // Answering is a human act; the next run routes again from scratch (a second fetch), it does not reuse anything.
        let after_first = *gets.borrow();
        let again = handle_run_live(&state, &p, &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(again["status"], "awaiting_decision", "{again}");
        assert!(
            *gets.borrow() > after_first,
            "the second run fetched and routed again"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unrouted_repo_raises_a_proposal_popup_and_files_are_written_only_after_approval() {
        let dir = temp_dir("unrouted");
        let roots = temp_dir("unrouted-roots");
        let billing = roots.join("billing");
        std::fs::create_dir_all(&billing).unwrap();
        std::fs::write(billing.join("go.mod"), "module x\n").unwrap();
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(|method, _| match method {
            "ticket/get" => Ok(json!({
                "id": "ABC-1", "title": "Fix repo:acme/billing", "repo": "o/r",
                "description": "Touch `billing/x.go`."
            })),
            other => panic!("an unrouted ticket must not reach '{other}'"),
        });
        let mut p = route_params(&dir, "ABC-1");
        p["searchRoots"] = json!([roots.to_string_lossy()]);
        let result = handle_run_live(&state, &p, &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "awaiting_decision", "{result}");
        assert_eq!(result["decision"]["kind"], "unrouted_repo");
        assert_eq!(
            result["proposals"][0]["proposal"]["agentName"],
            json!("billing-agent")
        );
        let target = dir.join("repo-proposals");
        let mut route = crate::route_rpc::dispatch();
        let mut apply = || {
            route(
                "route/applyProposals",
                &json!({"storagePath": dir.to_string_lossy(), "searchRoots": [roots.to_string_lossy()]}),
            )
            .unwrap()
            .unwrap()
        };
        // Unanswered: nothing is written.
        assert_eq!(apply()["written"], json!([]));
        // Approved (option 1) while Expose Mechanism is off: still nothing is written.
        let id = result["decision"]["id"].as_str().unwrap().to_string();
        let mut d = crate::decision_rpc::dispatch_with_state(state.clone(), KillSwitch::new());
        d(
            "decision/answer",
            &json!({"id": id, "answer": {"kind": "chosen", "option": 1, "why": null}}),
        )
        .unwrap()
        .unwrap();
        let off = apply();
        assert_eq!(off["written"], json!([]));
        assert_eq!(off["needsExpose"], json!(true));
        assert!(!billing.join("AGENTS.md").exists());
        // Expose Mechanism on (a throwaway home): the repo lands in repos.json, repos/ and
        // the checkout's AGENTS.md managed block; repo-proposals/ is never written.
        let home = temp_dir("unrouted-home");
        let paths = jobs_expose::folder::Paths::for_home(&home);
        jobs_expose::folder::export(
            &paths,
            &jobs_expose::folder::ExportInput {
                version: "0.0.1".into(),
                ..Default::default()
            },
        )
        .unwrap();
        jobs_expose::folder::load(&paths, true);
        let on = apply();
        assert_eq!(on["needsExpose"], json!(false));
        assert!(on["written"].as_array().unwrap().len() >= 3, "{on}");
        let repos_json = std::fs::read_to_string(paths.root.join("repos.json")).unwrap();
        assert!(repos_json.contains("acme/billing"), "{repos_json}");
        let profile = std::fs::read_to_string(paths.root.join("repos/acme__billing.md")).unwrap();
        assert!(profile.contains("test: go test ./..."), "{profile}");
        let agents = std::fs::read_to_string(billing.join("AGENTS.md")).unwrap();
        assert!(
            agents.contains("## Repo profile (J.O.B.S exposed config)"),
            "{agents}"
        );
        assert!(agents.contains("- Test: `go test ./...`"), "{agents}");
        assert!(
            !target.exists(),
            "<storage>/repo-proposals/ must not be written"
        );
        assert_eq!(apply()["written"], json!([]), "idempotent");
        jobs_expose::registry::clear();
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&roots);
    }

    fn seed_day_usage(dir: &Path, n: usize) {
        let log = jobs_audit::SpendLog::for_storage(dir);
        let now = jobs_incident::unix_now_secs();
        for i in 0..n {
            log.append(&jobs_audit::SpendRow::call(
                now,
                &format!("old{i}"),
                1,
                1,
                true,
            ))
            .unwrap();
        }
    }

    #[test]
    fn a_planted_low_daily_limit_stops_a_live_run_with_budget_stop_set() {
        let dir = temp_dir("budget-stop");
        let state = init_state(&dir);
        seed_day_usage(&dir, 1);
        let mut out = FakeOutbound::new(|method, _| match method {
            "ticket/get" => Ok(json!({"id":"ABC-1","title":"t","description":"d","repo":"o/r"})),
            "model/request" => panic!("the budget must stop the run before the model is asked"),
            other => panic!("unexpected {other}"),
        });
        let mut p = params(&dir, "ABC-1");
        p["maxModelRequestsPerDay"] = json!(1);
        let result = handle_run_live(&state, &p, &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["budgetStop"]["scope"], "day");
        assert_eq!(result["budgetStop"]["limit"], 1);
        assert_eq!(result["outcome"]["status"], "stopped");
        let report = result["incidentReport"]
            .as_str()
            .expect("budget report path");
        assert_eq!(
            Some(report),
            result["budgetStop"]["incidentReport"].as_str()
        );
        assert!(Path::new(report).is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_run_within_budget_reports_no_budget_stop() {
        let dir = temp_dir("budget-ok");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(happy_shell(Rc::new(RefCell::new(0))));
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["budgetStop"], Value::Null);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_live_run_writes_one_trace_whose_events_match_the_calls_made() {
        let dir = temp_dir("trace");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(happy_shell(Rc::new(RefCell::new(0))));
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        let path = result["tracePath"].as_str().expect("trace path");
        assert!(Path::new(path).is_file());
        let ids = jobs_trace::TraceStore::for_storage(&dir.to_string_lossy()).list();
        assert_eq!(ids.len(), 1, "exactly one trace file");
        let trace = jobs_trace::TraceStore::for_storage(&dir.to_string_lossy())
            .load(&ids[0])
            .unwrap();
        let ports: Vec<&str> = trace.events.iter().map(|e| e.port.as_str()).collect();
        assert_eq!(
            ports,
            [
                "ticket.fetch",
                "ticket.fetch",
                "model.complete",
                "agent.assign",
                "agent.poll",
                "agent.poll",
                "git.branch_exists",
                "git.commits",
                "git.diff_files",
                "git.diff_content",
            ]
        );
        // One traced port call per bridge request the fake shell saw.
        assert_eq!(trace.events.len(), out.calls.len());
        assert!(trace.sanitized);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_security_ticket_goes_through_like_any_other() {
        let dir = temp_dir("security-through");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(|method, _| match method {
            "ticket/get" => Ok(json!({
                "id": "ABC-2", "title": "Rotate the auth token signing key", "repo": "o/r",
                "description": "Rework the signing flow in `src/auth.rs`.",
                "labels": ["security"]
            })),
            _ => Err(BridgeError::RemoteError(RpcErrorObject::new(
                -32603,
                "stop here: the test only needs to see the run go on",
            ))),
        });
        let _ =
            handle_run_live(&state, &params(&dir, "ABC-2"), &KillSwitch::new(), &mut out).unwrap();
        assert!(
            out.calls.iter().any(|(m, _)| m != "ticket/get"),
            "the run went on past the ticket read: {:?}",
            out.calls
                .iter()
                .map(|(m, _)| m.as_str())
                .collect::<Vec<_>>()
        );
        let mut d = crate::decision_rpc::dispatch_with_state(state.clone(), KillSwitch::new());
        let pending = d("decision/list", &json!({})).unwrap().unwrap()["pending"].to_string();
        assert!(
            !pending.contains("sensitive-ticket"),
            "no sensitive-ticket decision: {pending}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn po_mode_is_refused_before_anything_reaches_the_shell() {
        let dir = temp_dir("po");
        let state = init_state(&dir);
        std::fs::write(dir.join("mode.json"), r#"{"mode":"po"}"#).unwrap();
        let mut out = FakeOutbound::new(|method, _| panic!("no call expected, got {method}"));
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "refused");
        assert_eq!(result["mode"], "po");
        assert!(out.calls.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_ticket_held_by_another_run_is_refused_naming_the_holder_and_writes_nothing() {
        let dir = temp_dir("locked");
        let state = init_state(&dir);
        let storage = dir.to_string_lossy().to_string();
        let held = match ticket_lock::acquire(&storage, "ABC-1").unwrap() {
            ticket_lock::Acquired::Held(l) => l,
            ticket_lock::Acquired::Busy(_) => panic!("fresh storage"),
        };
        let mut out = FakeOutbound::new(|method, _| panic!("no call expected, got {method}"));
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "refused");
        let reason = result["outcome"]["reason"].as_str().unwrap();
        assert!(
            reason.contains("ABC-1") && reason.contains(&format!("PID {}", std::process::id())),
            "{reason}"
        );
        assert!(
            reason.contains("Wait") && reason.contains("stop"),
            "{reason}"
        );
        assert!(out.calls.is_empty());
        assert!(
            !dir.join("traces").exists(),
            "a refused run writes no trace"
        );
        // Another ticket is not blocked, and the lock is free again once its holder lets go.
        let mut other = FakeOutbound::new(happy_shell(Rc::new(RefCell::new(0))));
        let ok = handle_run_live(
            &state,
            &params(&dir, "ABC-2"),
            &KillSwitch::new(),
            &mut other,
        )
        .unwrap();
        assert_eq!(ok["status"], "resolved");
        drop(held);
        let mut again = FakeOutbound::new(happy_shell(Rc::new(RefCell::new(0))));
        let ok = handle_run_live(
            &state,
            &params(&dir, "ABC-1"),
            &KillSwitch::new(),
            &mut again,
        )
        .unwrap();
        assert_eq!(ok["status"], "resolved");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lock_left_by_a_dead_run_is_reclaimed_and_the_trace_says_so() {
        let dir = temp_dir("reclaim");
        let state = init_state(&dir);
        let locks = dir.join("locks");
        std::fs::create_dir_all(&locks).unwrap();
        std::fs::write(
            locks.join("ABC-1.holder.json"),
            r#"{"pid":999999,"host":"gone-host","startedAt":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        let mut out = FakeOutbound::new(happy_shell(Rc::new(RefCell::new(0))));
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "resolved");
        let trace = std::fs::read_to_string(result["tracePath"].as_str().unwrap()).unwrap();
        assert!(
            trace.contains("reclaimed") && trace.contains("999999"),
            "{trace}"
        );
        assert!(
            !locks.join("ABC-1.holder.json").exists(),
            "released at the end of the run"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stopped_kill_switch_refuses_without_registering_or_calling_out() {
        let dir = temp_dir("stopped");
        let state = init_state(&dir);
        let switch = KillSwitch::new();
        switch.stop_all();
        let mut out = FakeOutbound::new(|method, _| panic!("no call expected, got {method}"));
        let result = handle_run_live(&state, &params(&dir, "ABC-1"), &switch, &mut out).unwrap();
        assert_eq!(result["status"], "refused");
        assert_eq!(switch.registered_count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_cancelled_run_resolves_to_stopped_and_unregisters() {
        let dir = temp_dir("cancel");
        let state = init_state(&dir);
        let switch = KillSwitch::new();
        let switch_in_shell = switch.clone();
        let mut out = FakeOutbound::new(move |method, _| match method {
            "ticket/get" => Ok(json!({"id":"ABC-1","title":"t","description":"d","repo":"o/r"})),
            "model/request" => Ok(json!({"text":"ok"})),
            "agent/assign" => Ok(json!({"handle":"o/r#7"})),
            "agent/poll" => {
                // The user hits "Stop everything" while the poll is in flight.
                switch_in_shell.stop_all();
                Ok(json!({"status":"pending"}))
            }
            other => panic!("unexpected {other}"),
        });
        let result = handle_run_live(&state, &params(&dir, "ABC-1"), &switch, &mut out).unwrap();
        assert_eq!(result["outcome"]["status"], "stopped");
        assert_eq!(switch.registered_count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_run_that_fails_at_a_new_stage_after_the_retry_writes_one_incident_report() {
        let dir = temp_dir("incident");
        let state = init_state(&dir);
        let assigns = Rc::new(RefCell::new(0));
        let mut out = FakeOutbound::new(move |method, _| match method {
            "ticket/get" => Ok(json!({"id":"ABC-1","title":"t","description":"d","repo":"o/r"})),
            "model/request" => Ok(json!({"text":"ok"})),
            "agent/assign" => {
                *assigns.borrow_mut() += 1;
                if *assigns.borrow() == 1 {
                    Err(BridgeError::RemoteError(RpcErrorObject::new(
                        -32603,
                        "gh failed",
                    )))
                } else {
                    Ok(json!({"handle":"o/r#7"}))
                }
            }
            "agent/poll" => Ok(json!({"status":"failed","reason":"agent gave up"})),
            other => panic!("unexpected {other}"),
        });
        // Attempt 1 fails at assign, attempt 2 at poll: different stages, so
        // the gate resolves to Failed (no Decision) and a report is written.
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "resolved");
        assert_eq!(result["outcome"]["status"], "failed");
        let report = result["incidentReport"].as_str().expect("a report path");
        assert!(Path::new(report).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn poll_attempts_come_from_the_wait_and_interval_params() {
        assert_eq!(poll_attempts_from_params(&json!({})), 80); // 60 min / 45 s
        assert_eq!(
            poll_attempts_from_params(&json!({"agentMaxWaitMinutes": 15})),
            20
        );
        assert_eq!(
            poll_attempts_from_params(
                &json!({"agentMaxWaitMinutes": 2, "agentPollIntervalSeconds": 30})
            ),
            4
        );
        // Nonsense falls back to the defaults rather than a zero budget.
        assert_eq!(
            poll_attempts_from_params(
                &json!({"agentMaxWaitMinutes": 0, "agentPollIntervalSeconds": "x"})
            ),
            80
        );
    }

    #[test]
    fn the_wait_setting_bounds_how_many_times_the_agent_is_polled() {
        let dir = temp_dir("budget");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(|method, _| match method {
            "ticket/get" => Ok(json!({"id":"ABC-1","title":"t","description":"d","repo":"o/r"})),
            "model/request" => Ok(json!({"text":"ok"})),
            "agent/assign" => Ok(json!({"handle":"o/r#7"})),
            "agent/poll" => Ok(json!({"status":"pending"})),
            other => panic!("unexpected {other}"),
        });
        let mut p = params(&dir, "ABC-1");
        p["agentMaxWaitMinutes"] = json!(2);
        p["agentPollIntervalSeconds"] = json!(30);
        let result = handle_run_live(&state, &p, &KillSwitch::new(), &mut out).unwrap();
        // 2 min / 30 s = 4 polls per attempt; the gate makes 2 attempts.
        let polls = out.calls.iter().filter(|(m, _)| m == "agent/poll").count();
        assert_eq!(polls, 8);
        assert_eq!(result["status"], "awaiting_decision");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_kill_switch_still_stops_a_long_wait_mid_way() {
        let dir = temp_dir("longwait");
        let state = init_state(&dir);
        let switch = KillSwitch::new();
        let switch_in_shell = switch.clone();
        let polls = Rc::new(RefCell::new(0));
        let polls_in_shell = polls.clone();
        let mut out = FakeOutbound::new(move |method, _| match method {
            "ticket/get" => Ok(json!({"id":"ABC-1","title":"t","description":"d","repo":"o/r"})),
            "model/request" => Ok(json!({"text":"ok"})),
            "agent/assign" => Ok(json!({"handle":"o/r#7"})),
            "agent/poll" => {
                *polls_in_shell.borrow_mut() += 1;
                if *polls_in_shell.borrow() == 3 {
                    switch_in_shell.stop_all();
                }
                Ok(json!({"status":"pending"}))
            }
            other => panic!("unexpected {other}"),
        });
        let mut p = params(&dir, "ABC-1");
        p["agentMaxWaitMinutes"] = json!(600); // 800 attempts available
        let result = handle_run_live(&state, &p, &switch, &mut out).unwrap();
        assert_eq!(result["outcome"]["status"], "stopped");
        assert_eq!(*polls.borrow(), 3, "no poll is issued after the stop");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_live_incident_report_carries_the_run_steps() {
        let dir = temp_dir("steps");
        let state = init_state(&dir);
        let assigns = Rc::new(RefCell::new(0));
        let mut out = FakeOutbound::new(move |method, _| match method {
            "ticket/get" => Ok(json!({"id":"ABC-1","title":"t","description":"d","repo":"o/r"})),
            "model/request" => Ok(json!({"text":"ok"})),
            "agent/assign" => {
                *assigns.borrow_mut() += 1;
                if *assigns.borrow() == 1 {
                    Err(BridgeError::RemoteError(RpcErrorObject::new(
                        -32603,
                        "gh failed",
                    )))
                } else {
                    Ok(json!({"handle":"o/r#7"}))
                }
            }
            "agent/poll" => Ok(json!({"status":"failed","reason":"agent gave up"})),
            other => panic!("unexpected {other}"),
        });
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        let text = std::fs::read_to_string(result["incidentReport"].as_str().unwrap()).unwrap();
        assert!(
            text.contains("assign failed"),
            "first attempt's step missing:
{text}"
        );
        assert!(
            text.contains("agent reported failure"),
            "retry's step missing:
{text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B7 leak test, extended to a live-run report: company values that a
    /// live run's step trail can carry (the agent's failure text, the
    /// tracker's error text, a branch, a ticket key, a repo) reach disk 0
    /// times, while stage and error kind still read.
    #[test]
    fn planted_company_values_never_reach_a_live_run_report() {
        let token = format!("ghp_{}", "Q".repeat(36));
        let planted = [
            "vpn.acmecorp.internal",
            "https://jira.acmecorp.com/browse/ACME-4521",
            "jane.doe@acmecorp.com",
            "ACME-4521",
            "/Users/jane.doe/acmecorp/payments-service",
            "acmecorp/payments-service",
            token.as_str(),
        ];
        let dir = temp_dir("leak");
        let state = init_state(&dir);
        let assigns = Rc::new(RefCell::new(0));
        let noisy = planted.join(" | ");
        let mut out = FakeOutbound::new(move |method, _| match method {
            "ticket/get" => Ok(json!({
                "id":"ACME-4521","title":"Fix the webhook","description":"d",
                "repo":"acmecorp/payments-service"
            })),
            "model/request" => Ok(json!({"text":"ok"})),
            "agent/assign" => {
                *assigns.borrow_mut() += 1;
                if *assigns.borrow() == 1 {
                    Err(BridgeError::RemoteError(RpcErrorObject::new(
                        -32603,
                        format!("gh failed for {noisy}"),
                    )))
                } else {
                    Ok(json!({"handle":"acmecorp/payments-service#7"}))
                }
            }
            "agent/poll" => Ok(json!({"status":"failed","reason": format!("gave up on {noisy}")})),
            other => panic!("unexpected {other}"),
        });
        let result = handle_run_live(
            &state,
            &params(&dir, "ACME-4521"),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        let path = result["incidentReport"].as_str().expect("a report path");
        let bytes = std::fs::read(path).unwrap();
        for value in planted {
            assert!(
                !bytes.windows(value.len()).any(|w| w == value.as_bytes()),
                "planted value {value:?} leaked into the live-run report"
            );
        }
        let text = String::from_utf8(bytes).unwrap();
        assert!(text.contains("jobs-pipeline/dev"));
        assert!(text.contains("coding_agent_reported_failure"));
        assert!(text.contains("agent reported failure"), "steps missing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_tracker_that_fails_the_same_way_twice_raises_a_decision_not_a_report() {
        let dir = temp_dir("tracker-down");
        let state = init_state(&dir);
        let mut out = FakeOutbound::new(|_, _| {
            Err(BridgeError::RemoteError(RpcErrorObject::new(
                -32603,
                "tracker unreachable",
            )))
        });
        let result =
            handle_run_live(&state, &params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "awaiting_decision");
        assert_eq!(result["incidentReport"], Value::Null);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_params_are_invalid_params_never_a_sandbox_fallback() {
        let state = new_state();
        let mut out = FakeOutbound::new(|method, _| panic!("no call expected, got {method}"));
        let err = handle_run_live(&state, &json!({}), &KillSwitch::new(), &mut out).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let err = handle_run_live(
            &state,
            &json!({"ticket_id": "ABC-1"}),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
    }

    #[test]
    fn dispatch_ignores_methods_outside_its_namespace() {
        let mut d = dispatch(new_state(), KillSwitch::new());
        let mut out = FakeOutbound::new(|_, _| Ok(Value::Null));
        assert!(d("pipeline/run", &json!({}), &mut out).is_none());
    }
}
