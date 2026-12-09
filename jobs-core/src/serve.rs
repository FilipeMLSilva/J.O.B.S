//! `jobs-core serve`: runs the JSON-RPC bridge over the process's own
//! stdin/stdout, which is how the TS extension talks to this binary once it
//! has spawned it as the sidecar (the design notes, milestone A2). This
//! function's only I/O is the two pipes the OS hands it — jobs-core never
//! opens a socket or makes an HTTP call, by construction: `jobs_bridge`
//! has no network dependency for it to reach for.
//!
//! `pipeline/runLive` (milestone B8) is the production Dev run: it drives the
//! same `DevPipeline`/`DecisionGate` as the sandbox path, but its ports ask
//! the TS extension over the bridge (`Bridge::serve_with_outbound`) for the
//! Jira, `gh` and git answers, so this process still never touches the
//! network. While it waits, `control/*` is answered via the bridge's
//! interleaved handler so the kill switch keeps working.
//!
//! `pipeline/run` (milestone A6/M3), `record/*` (milestone B3) and
//! `decision/*` plus `pipeline/runGuarded` (milestone A7) are the
//! product-specific methods registered here via `Bridge::serve_with` —
//! everything else still goes through `jobs_bridge`'s own built-ins. Three
//! independent dispatches are composed into the one `extra` closure
//! `serve_with` accepts: `record_rpc::dispatch()` and `decision_rpc::dispatch()`
//! each own their own state, opened lazily on their own `*/init` call, and
//! are tried in turn once `pipeline/run` itself doesn't match, so no module
//! has to know another exists beyond this one composition point.

use std::io;
use std::process::ExitCode;

use jobs_bridge::Bridge;
use jobs_core::control::KillSwitch;
use jobs_core::pipeline_run;

pub fn run() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut bridge = Bridge::new(stdin.lock(), stdout.lock());

    // B2: one KillSwitch per sidecar connection, shared with every RPC
    // module that starts a cancellable operation. `pipeline_run::handle`
    // (a library function) takes it directly; `control_rpc::dispatch`
    // exposes it as `control/stopAll`/`control/start`/`control/status`.
    let kill_switch = KillSwitch::new();

    let decision_state = crate::decision_rpc::new_state();
    let mut adhoc_dispatch =
        crate::adhoc_rpc::dispatch(decision_state.clone(), kill_switch.clone());
    let mut record_dispatch = crate::record_rpc::dispatch();
    let mut decision_dispatch =
        crate::decision_rpc::dispatch_with_state(decision_state.clone(), kill_switch.clone());
    // C2: PR review drafts raise their approval popup on the shared decision state.
    let mut review_dispatch =
        crate::review_rpc::dispatch(decision_state.clone(), kill_switch.clone());
    let mut models_dispatch = crate::models_rpc::dispatch(kill_switch.clone()); // Stage I: models/ask
    let mut viewers_dispatch = crate::viewers_rpc::dispatch(kill_switch.clone()); // H2: viewers/ask, viewers/breakage
    let mut devagent_dispatch = crate::devagent_rpc::dispatch(kill_switch.clone()); // E2
    let mut inbox_dispatch = crate::inbox_rpc::dispatch();
    let mut standup_dispatch =
        crate::standup_rpc::dispatch(decision_state.clone(), kill_switch.clone());
    let mut live_dispatch = crate::live_rpc::dispatch(decision_state, kill_switch.clone());
    let mut briefing_dispatch = crate::briefing_rpc::dispatch();
    let mut mode_dispatch = crate::mode_rpc::dispatch();
    let mut incident_dispatch = crate::incident_rpc::dispatch();
    let mut automation_dispatch = crate::automation_rpc::dispatch(); // E7
    let mut docs_dispatch = crate::docs_rpc::dispatch();
    let mut trace_dispatch = crate::trace_rpc::dispatch();
    let mut tunables_dispatch = crate::tunables_rpc::dispatch(); // the design notes F1: tunables/list, tunables/set
    let mut audit_dispatch = crate::audit_rpc::dispatch();
    let mut budget_dispatch = crate::budget_rpc::dispatch();
    let mut wizard_dispatch = crate::wizard_rpc::dispatch();
    let mut plan_dispatch = crate::plan_rpc::dispatch(); // C3
    let mut route_dispatch = crate::route_rpc::dispatch(); // C4
    let mut rlcd_dispatch = crate::rlcd_rpc::dispatch(); // C9
    let mut agentsmd_dispatch = crate::agentsmd_rpc::dispatch(); // D4
    let mut health_dispatch = crate::health_rpc::dispatch(); // D6
    let mut context_dispatch = crate::context_rpc::dispatch(); // D7
    let mut learn_dispatch = crate::learn_rpc::dispatch(); // E6
    let mut expose_dispatch = crate::expose_rpc::dispatch(); // Expose Mechanism
    let mut roster_dispatch = crate::roster_rpc::dispatch(); // Stage K: the agent roster and the Hardline move
    let mut agents_dispatch = crate::agents_rpc::dispatch(); // F3: the custom agents, from the wizard
    let mut po_dispatch = crate::po_rpc::dispatch(kill_switch.clone());
    let mut control_dispatch = crate::control_rpc::dispatch(kill_switch.clone());
    // C5/C6: archive search + docs generate (asks the model through `out`), standup + worklog drafts.
    let mut research_dispatch = crate::research_rpc::dispatch(kill_switch.clone());

    // B8: a live run blocks inside `pipeline/runLive` while it asks the shell
    // for Jira/`gh`/git answers. `control/*` must still be answerable then, or
    // `Stop everything` could not reach a run that is waiting on the shell.
    // `incident/recovery` too: a retry or fallback made while the sidecar waits on a model/gh/git answer writes its report at once (the
    // model routing reports from inside a `model/request`), instead of the request being refused as an unknown method.
    let mut interleaved_control = crate::control_rpc::dispatch(kill_switch.clone());
    bridge.set_interleaved_handler(move |m, p| {
        interleaved_control(m, p).or_else(|| crate::incident_rpc::recovery_only(m, p))
    });

    let result = bridge.serve_with_outbound(move |method, params, out| {
        // A request starts with no prompt noted, so a call that renders none (the writer, the checkers) is a development call.
        jobs_expose::clear_role();
        // the design notes: remember where storage is, and write a report for every retry or fallback a store left a note about.
        jobs_core::recovery::remember_storage(params);
        let answer = match method {
            "pipeline/run" => Some(pipeline_run::handle(params, &kill_switch)),
            "pipeline/runLive" => live_dispatch(method, params, out),
            // P4/P5: PO-mode story refinement (may ask the model through `out`).
            m if m.starts_with("po/") => po_dispatch(method, params, out),
            m if m.starts_with("adhoc/") => adhoc_dispatch(method, params, out),
            // C2: PR review (asks the model through `out`; posts nothing itself).
            // E2: developer agent proposals (asks the model through `out`; applies and commits nothing).
            m if m.starts_with("devagent/") => devagent_dispatch(method, params, out),
            m if m.starts_with("review/") => review_dispatch(method, params, out),
            m if m.starts_with("viewers/") => viewers_dispatch(method, params, out),
            m if m.starts_with("models/") => models_dispatch(method, params, out),
            // C5: archive search, docs verify and docs generate (cost first, then the model through `out`).
            m if m.starts_with("research/") || m == "docs/verify" || m == "docs/generate" => {
                research_dispatch(method, params, out)
            }
            _ => decision_dispatch(method, params)
                .or_else(|| inbox_dispatch(method, params))
                .or_else(|| record_dispatch(method, params))
                .or_else(|| briefing_dispatch(method, params))
                .or_else(|| mode_dispatch(method, params))
                .or_else(|| control_dispatch(method, params))
                .or_else(|| incident_dispatch(method, params))
                .or_else(|| automation_dispatch(method, params))
                .or_else(|| standup_dispatch(method, params))
                .or_else(|| docs_dispatch(method, params))
                .or_else(|| trace_dispatch(method, params))
                .or_else(|| audit_dispatch(method, params))
                .or_else(|| budget_dispatch(method, params))
                .or_else(|| wizard_dispatch(method, params))
                .or_else(|| plan_dispatch(method, params))
                .or_else(|| route_dispatch(method, params))
                .or_else(|| rlcd_dispatch(method, params))
                .or_else(|| agentsmd_dispatch(method, params))
                .or_else(|| health_dispatch(method, params))
                .or_else(|| context_dispatch(method, params))
                .or_else(|| learn_dispatch(method, params))
                .or_else(|| expose_dispatch(method, params))
                .or_else(|| agents_dispatch(method, params))
                .or_else(|| roster_dispatch(method, params))
                .or_else(|| tunables_dispatch(method, params)),
        };
        jobs_core::recovery::flush_notes();
        answer
    });

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("jobs-core serve: {err}");
            ExitCode::FAILURE
        }
    }
}
