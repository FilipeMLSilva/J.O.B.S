//! Replay ports: implement the same traits as the real ones but answer only
//! from a recorded trace. They hold no port, no network client and no model.
//! Calls must arrive in the recorded order with the recorded input hash; any
//! deviation is logged as a divergence and answered with an error, so a run
//! that no longer behaves as recorded fails loudly instead of passing.

use std::cell::RefCell;
use std::rc::Rc;

use jobs_pipeline::dev::{
    AgentHandle, AgentStatus, CodingAgent, CodingAgentError, GitInspector, GitInspectorError, Plan,
    PrRequest, PullRequestError, PullRequests, Ticket, TicketSource, TicketSourceError,
};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use jobs_pipeline::CancelToken;
use serde_json::Value;

use crate::record::{plan_text, pr_request_text};
use crate::trace::{hash_text, Trace, TraceEvent};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayError {
    /// The trace was sanitized and this event's output was withheld.
    Redacted { seq: u64, port: String },
    /// The run asked for something the trace does not say happened.
    Diverged(String),
}

impl std::fmt::Display for ReplayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReplayError::Redacted { seq, port } => write!(
                f,
                "event {seq} ({port}) was redacted on disk; replay needs the in-memory trace"
            ),
            ReplayError::Diverged(m) => write!(f, "replay diverged: {m}"),
        }
    }
}

impl std::error::Error for ReplayError {}

struct State {
    events: Vec<TraceEvent>,
    cursor: usize,
    problems: Vec<ReplayError>,
}

#[derive(Clone)]
pub struct Replay {
    state: Rc<RefCell<State>>,
    cancel: CancelToken,
}

impl Replay {
    pub fn new(trace: &Trace, cancel: &CancelToken) -> Self {
        Self {
            state: Rc::new(RefCell::new(State {
                events: trace.events.clone(),
                cursor: 0,
                problems: Vec::new(),
            })),
            cancel: cancel.clone(),
        }
    }

    /// Consume the next event, which must be `port` with `input`'s hash.
    fn next(&self, port: &str, input: &str) -> Result<Value, String> {
        let mut st = self.state.borrow_mut();
        let Some(ev) = st.events.get(st.cursor).cloned() else {
            let e =
                ReplayError::Diverged(format!("{port} called but the trace has no more events"));
            let m = e.to_string();
            st.problems.push(e);
            return Err(m);
        };
        if ev.port != port || ev.input_hash != hash_text(input) {
            let e = ReplayError::Diverged(format!(
                "event {} expected {} (input {}), run called {} (input {})",
                ev.seq,
                ev.port,
                ev.input_hash,
                port,
                hash_text(input)
            ));
            let m = e.to_string();
            st.problems.push(e);
            return Err(m);
        }
        st.cursor += 1;
        match ev.output {
            Some(v) => {
                if ev.cancelled_after {
                    self.cancel.cancel();
                }
                Ok(v)
            }
            None => {
                let e = ReplayError::Redacted {
                    seq: ev.seq,
                    port: ev.port,
                };
                let m = e.to_string();
                st.problems.push(e);
                Err(m)
            }
        }
    }

    /// Problems seen so far plus any events the run never consumed.
    pub fn finish(&self) -> Vec<ReplayError> {
        let st = self.state.borrow();
        let mut out = st.problems.clone();
        if st.cursor < st.events.len() {
            out.push(ReplayError::Diverged(format!(
                "{} recorded event(s) never consumed (next: {})",
                st.events.len() - st.cursor,
                st.events[st.cursor].port
            )));
        }
        out
    }

    pub fn ticket_source(&self) -> ReplayTicketSource {
        ReplayTicketSource(self.clone())
    }
    pub fn model(&self) -> ReplayModel {
        ReplayModel(self.clone())
    }
    pub fn agent(&self) -> ReplayAgent {
        ReplayAgent(self.clone())
    }
    pub fn pull_requests(&self) -> ReplayPullRequests {
        ReplayPullRequests(self.clone())
    }
    pub fn git(&self) -> ReplayGit {
        ReplayGit(self.clone())
    }
}

/// Split `{"ok": v}` / `{"err": m}`.
fn unwrap(v: Result<Value, String>) -> Result<Value, String> {
    let v = v?;
    if let Some(e) = v.get("err").and_then(Value::as_str) {
        return Err(e.to_string());
    }
    v.get("ok")
        .cloned()
        .ok_or_else(|| "malformed trace output".to_string())
}

pub struct ReplayTicketSource(Replay);
impl TicketSource for ReplayTicketSource {
    fn fetch(&self, id: &str) -> Result<Ticket, TicketSourceError> {
        let v = unwrap(self.0.next("ticket.fetch", id)).map_err(TicketSourceError)?;
        serde_json::from_value(v).map_err(|e| TicketSourceError(e.to_string()))
    }
}

pub struct ReplayModel(Replay);
impl ModelClient for ReplayModel {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        let v = unwrap(self.0.next("model.complete", prompt)).map_err(ModelClientError)?;
        Ok(v.as_str().unwrap_or_default().to_string())
    }
}

pub struct ReplayAgent(Replay);
impl CodingAgent for ReplayAgent {
    fn assign(&self, ticket: &Ticket, plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
        let input = format!("{}|{}", ticket.id, plan_text(plan));
        let v = unwrap(self.0.next("agent.assign", &input)).map_err(CodingAgentError)?;
        Ok(AgentHandle(v.as_str().unwrap_or_default().to_string()))
    }
    fn poll(&self, handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        let v = unwrap(self.0.next("agent.poll", &handle.0)).map_err(CodingAgentError)?;
        let s = |k: &str| {
            v.get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        match v.get("status").and_then(Value::as_str) {
            Some("pending") => Ok(AgentStatus::Pending),
            Some("pr_opened") => Ok(AgentStatus::PrOpened {
                pr_url: s("pr_url"),
                branch: s("branch"),
            }),
            Some("failed") => Ok(AgentStatus::Failed {
                reason: s("reason"),
            }),
            _ => Err(CodingAgentError("malformed trace status".into())),
        }
    }
}

pub struct ReplayGit(Replay);
impl ReplayGit {
    fn get(&self, port: &str, repo: &str, branch: &str) -> Result<Value, GitInspectorError> {
        unwrap(self.0.next(port, &format!("{repo}@{branch}"))).map_err(GitInspectorError)
    }
}
fn strings(v: Value) -> Vec<String> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}
impl GitInspector for ReplayGit {
    fn branch_exists(&self, repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        Ok(self
            .get("git.branch_exists", repo, branch)?
            .as_bool()
            .unwrap_or(false))
    }
    fn commits(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(strings(self.get("git.commits", repo, branch)?))
    }
    fn diff_files(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(strings(self.get("git.diff_files", repo, branch)?))
    }
    fn diff_content(&self, repo: &str, branch: &str) -> Result<String, GitInspectorError> {
        Ok(self
            .get("git.diff_content", repo, branch)?
            .as_str()
            .unwrap_or_default()
            .to_string())
    }
}

pub struct ReplayPullRequests(Replay);
impl PullRequests for ReplayPullRequests {
    fn existing(&self, repo: &str, branch: &str) -> Result<Option<String>, PullRequestError> {
        let v = unwrap(self.0.next("pr.existing", &format!("{repo}@{branch}")))
            .map_err(PullRequestError)?;
        Ok(v.as_str().map(str::to_string))
    }
    fn open(&self, request: &PrRequest) -> Result<String, PullRequestError> {
        let v =
            unwrap(self.0.next("pr.open", &pr_request_text(request))).map_err(PullRequestError)?;
        Ok(v.as_str().unwrap_or_default().to_string())
    }
}
