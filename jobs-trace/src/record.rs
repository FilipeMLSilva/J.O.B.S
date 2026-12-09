//! Recording decorators. Each wraps one of the pipeline's ports, forwards the
//! call unchanged, and appends a [`TraceEvent`]; the pipeline cannot tell the
//! difference, which is why neither `dev/` nor `po/` is touched.

use std::cell::RefCell;
use std::rc::Rc;

use jobs_pipeline::dev::{
    AgentHandle, AgentStatus, CodingAgent, CodingAgentError, GitInspector, GitInspectorError, Plan,
    PrRequest, PullRequestError, PullRequests, Ticket, TicketSource, TicketSourceError,
};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use jobs_pipeline::CancelToken;
use serde_json::{json, Value};

use crate::trace::{hash_text, preview, RunResult, Trace, TraceEvent, TRACE_VERSION};

#[derive(Default)]
struct State {
    events: Vec<TraceEvent>,
}

/// Shared handle all decorators of one run append to.
#[derive(Clone)]
pub struct Recorder {
    state: Rc<RefCell<State>>,
    cancel: CancelToken,
}

pub(crate) fn ok(v: Value) -> Value {
    json!({ "ok": v })
}
pub(crate) fn err(m: &str) -> Value {
    json!({ "err": m })
}

pub(crate) fn status_to_value(s: &AgentStatus) -> Value {
    match s {
        AgentStatus::Pending => json!({"status": "pending"}),
        AgentStatus::PrOpened { pr_url, branch } => {
            json!({"status": "pr_opened", "pr_url": pr_url, "branch": branch})
        }
        AgentStatus::Failed { reason } => json!({"status": "failed", "reason": reason}),
    }
}

pub(crate) fn plan_text(plan: &Plan) -> String {
    format!("{plan:?}")
}

impl Recorder {
    /// `cancel` is the token the run is driven with; its state after every
    /// port call is recorded so a replay can flip its own token at the same
    /// point (the kill switch is the only non-port input to a run).
    pub fn new(cancel: &CancelToken) -> Self {
        Self {
            state: Rc::new(RefCell::new(State::default())),
            cancel: cancel.clone(),
        }
    }

    pub(crate) fn push(&self, port: &str, input: &str, output: Value) {
        let mut st = self.state.borrow_mut();
        let out_text = output.to_string();
        let seq = st.events.len() as u64;
        st.events.push(TraceEvent {
            seq,
            port: port.to_string(),
            input_hash: hash_text(input),
            input_preview: preview(input),
            output_hash: hash_text(&out_text),
            output_preview: preview(&out_text),
            output: Some(output),
            redacted: false,
            cancelled_after: self.cancel.is_cancelled(),
        });
    }

    /// Record a pure deterministic check (mode gate, PO detector) as one event.
    pub fn check(&self, name: &str, input: &str, result: &str) {
        self.push("check", &format!("{name}:{input}"), ok(json!(result)));
    }

    pub fn ticket_source<T: TicketSource>(&self, inner: T) -> TracedTicketSource<T> {
        TracedTicketSource {
            inner,
            rec: self.clone(),
        }
    }
    pub fn model<M: ModelClient>(&self, inner: M) -> TracedModel<M> {
        TracedModel {
            inner,
            rec: self.clone(),
        }
    }
    pub fn agent<C: CodingAgent>(&self, inner: C) -> TracedAgent<C> {
        TracedAgent {
            inner,
            rec: self.clone(),
        }
    }
    pub fn pull_requests<'a>(&self, inner: &'a dyn PullRequests) -> TracedPullRequests<'a> {
        TracedPullRequests {
            inner,
            rec: self.clone(),
        }
    }
    pub fn git<G: GitInspector>(&self, inner: G) -> TracedGit<G> {
        TracedGit {
            inner,
            rec: self.clone(),
        }
    }

    /// Seal the run into a [`Trace`].
    pub fn finish(
        &self,
        run_id: &str,
        ticket_id: &str,
        max_poll_attempts: usize,
        cancelled_at_start: bool,
        resume_option: Option<u8>,
        result: RunResult,
    ) -> Trace {
        Trace {
            version: TRACE_VERSION,
            run_id: run_id.to_string(),
            ticket_id: ticket_id.to_string(),
            max_poll_attempts,
            cancelled_at_start,
            resume_option,
            sanitized: false,
            adhoc: None,
            ticket_id_redacted: false,
            overrides: jobs_expose::active_overrides(),
            notes: Vec::new(),
            events: self.state.borrow().events.clone(),
            result,
        }
    }
}

pub struct TracedTicketSource<T> {
    inner: T,
    rec: Recorder,
}
impl<T: TicketSource> TicketSource for TracedTicketSource<T> {
    fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
        let r = self.inner.fetch(ticket_id);
        let out = match &r {
            Ok(t) => ok(serde_json::to_value(t).expect("Ticket serializes")),
            Err(TicketSourceError(m)) => err(m),
        };
        self.rec.push("ticket.fetch", ticket_id, out);
        r
    }
}

pub struct TracedModel<M> {
    inner: M,
    rec: Recorder,
}
impl<M: ModelClient> ModelClient for TracedModel<M> {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        let r = self.inner.complete(prompt);
        let out = match &r {
            Ok(t) => ok(json!(t)),
            Err(ModelClientError(m)) => err(m),
        };
        self.rec.push("model.complete", prompt, out);
        r
    }
}

pub struct TracedAgent<C> {
    inner: C,
    rec: Recorder,
}
impl<C: CodingAgent> CodingAgent for TracedAgent<C> {
    fn assign(&self, ticket: &Ticket, plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
        let r = self.inner.assign(ticket, plan);
        let out = match &r {
            Ok(AgentHandle(h)) => ok(json!(h)),
            Err(CodingAgentError(m)) => err(m),
        };
        self.rec.push(
            "agent.assign",
            &format!("{}|{}", ticket.id, plan_text(plan)),
            out,
        );
        r
    }
    fn poll(&self, handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        let r = self.inner.poll(handle);
        let out = match &r {
            Ok(s) => ok(status_to_value(s)),
            Err(CodingAgentError(m)) => err(m),
        };
        self.rec.push("agent.poll", &handle.0, out);
        r
    }
}

pub struct TracedGit<G> {
    inner: G,
    rec: Recorder,
}
fn git_input(repo: &str, branch: &str) -> String {
    format!("{repo}@{branch}")
}
fn git_out<T>(r: &Result<T, GitInspectorError>, f: impl Fn(&T) -> Value) -> Value {
    match r {
        Ok(v) => ok(f(v)),
        Err(GitInspectorError(m)) => err(m),
    }
}
impl<G: GitInspector> GitInspector for TracedGit<G> {
    fn branch_exists(&self, repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        let r = self.inner.branch_exists(repo, branch);
        self.rec.push(
            "git.branch_exists",
            &git_input(repo, branch),
            git_out(&r, |b| json!(b)),
        );
        r
    }
    fn commits(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        let r = self.inner.commits(repo, branch);
        self.rec.push(
            "git.commits",
            &git_input(repo, branch),
            git_out(&r, |v| json!(v)),
        );
        r
    }
    fn diff_files(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        let r = self.inner.diff_files(repo, branch);
        self.rec.push(
            "git.diff_files",
            &git_input(repo, branch),
            git_out(&r, |v| json!(v)),
        );
        r
    }
    fn diff_content(&self, repo: &str, branch: &str) -> Result<String, GitInspectorError> {
        let r = self.inner.diff_content(repo, branch);
        self.rec.push(
            "git.diff_content",
            &git_input(repo, branch),
            git_out(&r, |v| json!(v)),
        );
        r
    }
}

pub struct TracedPullRequests<'a> {
    inner: &'a dyn PullRequests,
    rec: Recorder,
}
pub(crate) fn pr_request_text(r: &PrRequest) -> String {
    format!("{r:?}")
}
impl PullRequests for TracedPullRequests<'_> {
    fn existing(&self, repo: &str, branch: &str) -> Result<Option<String>, PullRequestError> {
        let r = self.inner.existing(repo, branch);
        let out = match &r {
            Ok(v) => ok(json!(v)),
            Err(PullRequestError(m)) => err(m),
        };
        self.rec.push("pr.existing", &git_input(repo, branch), out);
        r
    }
    fn open(&self, request: &PrRequest) -> Result<String, PullRequestError> {
        let r = self.inner.open(request);
        let out = match &r {
            Ok(u) => ok(json!(u)),
            Err(PullRequestError(m)) => err(m),
        };
        self.rec.push("pr.open", &pr_request_text(request), out);
        r
    }
}
