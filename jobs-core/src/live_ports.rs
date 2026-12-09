//! Production ports for Dev mode's pipeline (the design notes milestone B8):
//! `TicketSource`, `CodingAgent`, `GitInspector` and `ModelClient`
//! implementations that reach the outside world by asking the shell (the TS
//! extension) over `jobs-bridge`, which is the only thing here that does I/O.
//! Jira (Atlassian MCP), `gh` and `git` all live in the extension; this file
//! only names the requests. `DevPipeline` and `DecisionGate` are used
//! unchanged, so step order, the secret scan and
//! the `jobs-guard` allow-list stay decided in Rust exactly as on the sandbox
//! path.
//!
//! Request methods sent to the shell (each answered by
//! `extension/src/live/handlers.ts`): `ticket/get`, `agent/assign`,
//! `agent/poll`, `git/branchExists`, `git/commits`, `git/diffFiles`,
//! `git/diffContent`, plus the existing `model/request`.

use std::cell::RefCell;

use jobs_bridge::{BridgeError, Outbound};
use jobs_pipeline::dev::{
    AgentHandle, AgentStatus, CodingAgent, CodingAgentError, GitInspector, GitInspectorError, Plan,
    PrRequest, PullRequestError, PullRequests, Ticket, TicketSource, TicketSourceError,
};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use serde_json::{json, Value};

/// One live connection to the shell, shared by every remote port of a run.
/// The ports take `&self` (their traits are `&self`), so the single
/// `&mut` [`Outbound`] sits behind a `RefCell`; a run is single-threaded.
pub struct RemoteLink<'a> {
    out: RefCell<&'a mut dyn Outbound>,
}

impl<'a> RemoteLink<'a> {
    pub fn new(out: &'a mut dyn Outbound) -> Self {
        Self {
            out: RefCell::new(out),
        }
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.out
            .borrow_mut()
            .call(method, params)
            .map_err(|err| match err {
                BridgeError::RemoteError(remote) => remote.message,
                other => other.to_string(),
            })
    }
}

fn string_field(value: &Value, key: &str) -> Result<String, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("the shell's answer had no string '{key}'"))
}

fn string_list(value: &Value, key: &str) -> Result<Vec<String>, String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("the shell's answer had no array '{key}'"))?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_string)
                .ok_or_else(|| format!("'{key}' held a non-string entry"))
        })
        .collect()
}

pub struct RemoteTicketSource<'l, 'a>(pub &'l RemoteLink<'a>);

impl TicketSource for RemoteTicketSource<'_, '_> {
    fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
        let answer = self
            .0
            .call("ticket/get", json!({ "ticket_id": ticket_id }))
            .map_err(TicketSourceError)?;
        serde_json::from_value::<Ticket>(answer)
            .map_err(|err| TicketSourceError(format!("malformed ticket from the shell: {err}")))
    }
}

pub struct RemoteCodingAgent<'l, 'a>(pub &'l RemoteLink<'a>);

fn plan_to_json(plan: &Plan) -> Value {
    json!({
        "milestones": plan
            .milestones
            .iter()
            .map(|m| json!({ "name": m.name, "breakpoint": m.breakpoint }))
            .collect::<Vec<_>>(),
        "planned_files": plan.planned_files,
    })
}

impl CodingAgent for RemoteCodingAgent<'_, '_> {
    fn assign(&self, ticket: &Ticket, plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
        let ticket_json = serde_json::to_value(ticket)
            .map_err(|err| CodingAgentError(format!("could not encode the ticket: {err}")))?;
        let answer = self
            .0
            .call(
                "agent/assign",
                json!({ "ticket": ticket_json, "plan": plan_to_json(plan) }),
            )
            .map_err(CodingAgentError)?;
        string_field(&answer, "handle")
            .map(AgentHandle)
            .map_err(CodingAgentError)
    }

    fn poll(&self, handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        let answer = self
            .0
            .call("agent/poll", json!({ "handle": handle.0 }))
            .map_err(CodingAgentError)?;
        let status = string_field(&answer, "status").map_err(CodingAgentError)?;
        match status.as_str() {
            "pending" => Ok(AgentStatus::Pending),
            "pr_opened" => Ok(AgentStatus::PrOpened {
                pr_url: string_field(&answer, "pr_url").map_err(CodingAgentError)?,
                branch: string_field(&answer, "branch").map_err(CodingAgentError)?,
            }),
            "failed" => Ok(AgentStatus::Failed {
                reason: string_field(&answer, "reason").map_err(CodingAgentError)?,
            }),
            other => Err(CodingAgentError(format!(
                "unknown coding-agent status '{other}' from the shell"
            ))),
        }
    }
}

pub struct RemoteGitInspector<'l, 'a>(pub &'l RemoteLink<'a>);

impl RemoteGitInspector<'_, '_> {
    fn ask(&self, method: &str, repo: &str, branch: &str) -> Result<Value, GitInspectorError> {
        self.0
            .call(method, json!({ "repo": repo, "branch": branch }))
            .map_err(GitInspectorError)
    }
}

impl GitInspector for RemoteGitInspector<'_, '_> {
    fn branch_exists(&self, repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        self.ask("git/branchExists", repo, branch)?
            .get("exists")
            .and_then(Value::as_bool)
            .ok_or_else(|| GitInspectorError("the shell's answer had no boolean 'exists'".into()))
    }

    fn commits(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        string_list(&self.ask("git/commits", repo, branch)?, "commits").map_err(GitInspectorError)
    }

    fn diff_files(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        string_list(&self.ask("git/diffFiles", repo, branch)?, "files").map_err(GitInspectorError)
    }

    fn diff_content(&self, repo: &str, branch: &str) -> Result<String, GitInspectorError> {
        string_field(&self.ask("git/diffContent", repo, branch)?, "content")
            .map_err(GitInspectorError)
    }
}

/// C11: the same four git facts as [`RemoteGitInspector`], but read from the
/// local branch (`git log`/`git diff` in the workspace) rather than from a
/// pull request, because ad-hoc work has no PR yet. Distinct `adhoc/git/*`
/// method names keep it from colliding with the live run's `git/*` handlers,
/// which only answer while a ticket run is active.
pub struct RemoteBranchGit<'l, 'a>(pub &'l RemoteLink<'a>);

impl RemoteBranchGit<'_, '_> {
    fn ask(&self, method: &str, repo: &str, branch: &str) -> Result<Value, GitInspectorError> {
        self.0
            .call(method, json!({ "repo": repo, "branch": branch }))
            .map_err(GitInspectorError)
    }
}

impl GitInspector for RemoteBranchGit<'_, '_> {
    fn branch_exists(&self, repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        self.ask("adhoc/git/branchExists", repo, branch)?
            .get("exists")
            .and_then(Value::as_bool)
            .ok_or_else(|| GitInspectorError("the shell's answer had no boolean 'exists'".into()))
    }

    fn commits(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        string_list(&self.ask("adhoc/git/commits", repo, branch)?, "commits")
            .map_err(GitInspectorError)
    }

    fn diff_files(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        string_list(&self.ask("adhoc/git/diffFiles", repo, branch)?, "files")
            .map_err(GitInspectorError)
    }

    fn diff_content(&self, repo: &str, branch: &str) -> Result<String, GitInspectorError> {
        string_field(&self.ask("adhoc/git/diffContent", repo, branch)?, "content")
            .map_err(GitInspectorError)
    }
}

/// C11: pull requests for ad-hoc runs, through the shell's `gh`.
pub struct RemotePullRequests<'l, 'a>(pub &'l RemoteLink<'a>);

impl PullRequests for RemotePullRequests<'_, '_> {
    fn existing(&self, repo: &str, branch: &str) -> Result<Option<String>, PullRequestError> {
        let answer = self
            .0
            .call(
                "adhoc/pr/existing",
                json!({ "repo": repo, "branch": branch }),
            )
            .map_err(PullRequestError)?;
        match answer.get("url") {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(url)) => Ok(Some(url.clone())),
            Some(_) => Err(PullRequestError(
                "the shell's answer had a non-string 'url'".into(),
            )),
        }
    }

    fn open(&self, request: &PrRequest) -> Result<String, PullRequestError> {
        let answer = self
            .0
            .call(
                "adhoc/pr/open",
                json!({
                    "repo": request.repo,
                    "branch": request.branch,
                    "base": request.base,
                    "title": request.title,
                    "body": request.body,
                }),
            )
            .map_err(PullRequestError)?;
        string_field(&answer, "url").map_err(PullRequestError)
    }
}

/// The `model/request` params: the prompt, plus a `model` to ask for when the
/// exposed `models.json` (role) or `repos.json` (repo) names one. Without one the
/// extension uses the user's pick, exactly as before.
pub fn model_request_params(prompt: &str) -> Value {
    let hint = jobs_expose::model_hint();
    let mut params = json!({ "prompt": prompt });
    if let Some(model) = hint.model {
        params["model"] = json!(model);
    }
    if let Some(role) = hint.role {
        params["role"] = json!(role);
    }
    // The model role (summarize, light, development) and where the model named came from; the shell resolves the
    // model by role (probed, with a fallback chain) and never downgrades development without asking.
    if let Some(model_role) = hint.model_role {
        params["modelRole"] = json!(model_role);
    }
    if let Some(source) = hint.source {
        params["modelSource"] = json!(source);
    }
    if let Some(repo) = hint.repo {
        params["repo"] = json!(repo);
    }
    params
}

/// `model/request` through the shell — the extension answers it with
/// `vscode.lm` (extension/src/vscodeLmModelProvider.ts), the only model path.
pub struct RemoteModelClient<'l, 'a>(pub &'l RemoteLink<'a>);

impl ModelClient for RemoteModelClient<'_, '_> {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        let answer = self
            .0
            .call("model/request", model_request_params(prompt))
            .map_err(ModelClientError)?;
        let text = string_field(&answer, "text").map_err(ModelClientError)?;
        // J14: a blank answer is an error here, once, for every caller. Whatever reads a model's JSON (the
        // developer agent, the review draft, the docs step, story drafting) would otherwise hunt for an object
        // in nothing, and a re-ask with the error text as input invents content. The shell has already retried
        // an empty stream (J13); what reaches this point is final.
        if text.trim().is_empty() {
            return Err(ModelClientError(NO_ASSISTANT_OUTPUT.to_string()));
        }
        Ok(text)
    }
}

/// J6: `model/request` for a checker. It carries the checkout the shell should give the model to read (its working
/// directory and extra directories) and the read-only tool list, so the shell can start the model with the real
/// files readable and with no shell and no edits. With no checkout it is exactly [`RemoteModelClient`].
pub struct CheckoutModelClient<'l, 'a> {
    link: &'l RemoteLink<'a>,
    checkout: Option<Value>,
}

impl<'l, 'a> CheckoutModelClient<'l, 'a> {
    pub fn new(link: &'l RemoteLink<'a>, checkout: Option<Value>) -> Self {
        Self { link, checkout }
    }
}

impl ModelClient for CheckoutModelClient<'_, '_> {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        let mut params = model_request_params(prompt);
        if let Some(c) = &self.checkout {
            params["checkout"] = c.clone();
            params["tools"] = json!(["view", "grep", "glob"]);
        }
        let answer = self
            .link
            .call("model/request", params)
            .map_err(ModelClientError)?;
        let text = string_field(&answer, "text").map_err(ModelClientError)?;
        if text.trim().is_empty() {
            return Err(ModelClientError(NO_ASSISTANT_OUTPUT.to_string()));
        }
        Ok(text)
    }
}

/// What every caller sees when the model answered with nothing (after the shell's own retries).
pub const NO_ASSISTANT_OUTPUT: &str = "the model returned no assistant output";

/// Test support (also used by the binary crate's `live_rpc` tests, which
/// cannot see this crate's `#[cfg(test)]` items): a scripted stand-in for
/// the bridge.
pub mod testing {
    use super::*;

    /// A scripted stand-in for the bridge: records every call and answers
    /// from a closure, so tests need no framing at all.
    type Responder = Box<dyn FnMut(&str, &Value) -> Result<Value, BridgeError>>;

    pub struct FakeOutbound {
        pub calls: Vec<(String, Value)>,
        responder: Responder,
    }

    impl FakeOutbound {
        pub fn new(
            responder: impl FnMut(&str, &Value) -> Result<Value, BridgeError> + 'static,
        ) -> Self {
            Self {
                calls: Vec::new(),
                responder: Box::new(responder),
            }
        }
    }

    impl Outbound for FakeOutbound {
        fn call(&mut self, method: &str, params: Value) -> Result<Value, BridgeError> {
            let answer = (self.responder)(method, &params);
            self.calls.push((method.to_string(), params));
            answer
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::FakeOutbound;
    use super::*;
    use jobs_bridge::RpcErrorObject;

    #[test]
    fn ticket_source_asks_ticket_get_and_parses_the_ticket() {
        let mut out = FakeOutbound::new(|method, _| {
            assert_eq!(method, "ticket/get");
            Ok(json!({"id":"T-1","title":"t","description":"d","repo":"o/r"}))
        });
        let link = RemoteLink::new(&mut out);
        let ticket = RemoteTicketSource(&link).fetch("T-1").unwrap();
        assert_eq!(ticket.repo, "o/r");
        assert_eq!(out.calls[0].1, json!({"ticket_id": "T-1"}));
    }

    #[test]
    fn a_remote_error_becomes_the_ports_error_message() {
        let mut out = FakeOutbound::new(|_, _| {
            Err(BridgeError::RemoteError(RpcErrorObject::new(
                -32603,
                "tracker unreachable",
            )))
        });
        let link = RemoteLink::new(&mut out);
        let err = RemoteTicketSource(&link).fetch("T-1").unwrap_err();
        assert_eq!(err.0, "tracker unreachable");
    }

    #[test]
    fn a_malformed_ticket_is_an_error_not_a_panic() {
        let mut out = FakeOutbound::new(|_, _| Ok(json!({"id": 7})));
        let link = RemoteLink::new(&mut out);
        assert!(RemoteTicketSource(&link)
            .fetch("T-1")
            .unwrap_err()
            .0
            .contains("malformed ticket"));
    }

    #[test]
    fn coding_agent_assign_sends_ticket_and_plan_and_returns_the_handle() {
        let mut out = FakeOutbound::new(|_, _| Ok(json!({"handle":"o/r#7"})));
        let link = RemoteLink::new(&mut out);
        let ticket = Ticket {
            id: "T-1".into(),
            title: "t".into(),
            description: "d".into(),
            repo: "o/r".into(),
            labels: Vec::new(),
        };
        let plan = jobs_pipeline::dev::build_plan(&ticket, "touch `src/a.rs`");
        let handle = RemoteCodingAgent(&link).assign(&ticket, &plan).unwrap();
        assert_eq!(handle, AgentHandle("o/r#7".into()));
        assert_eq!(out.calls[0].0, "agent/assign");
        assert_eq!(out.calls[0].1["ticket"]["repo"], "o/r");
        assert_eq!(out.calls[0].1["plan"]["planned_files"][0], "src/a.rs");
    }

    #[test]
    fn coding_agent_poll_maps_every_status() {
        for (answer, expected) in [
            (json!({"status":"pending"}), AgentStatus::Pending),
            (
                json!({"status":"pr_opened","pr_url":"u","branch":"b"}),
                AgentStatus::PrOpened {
                    pr_url: "u".into(),
                    branch: "b".into(),
                },
            ),
            (
                json!({"status":"failed","reason":"nope"}),
                AgentStatus::Failed {
                    reason: "nope".into(),
                },
            ),
        ] {
            let mut out = FakeOutbound::new(move |_, _| Ok(answer.clone()));
            let link = RemoteLink::new(&mut out);
            assert_eq!(
                RemoteCodingAgent(&link)
                    .poll(&AgentHandle("h".into()))
                    .unwrap(),
                expected
            );
        }
        let mut out = FakeOutbound::new(|_, _| Ok(json!({"status":"weird"})));
        let link = RemoteLink::new(&mut out);
        assert!(RemoteCodingAgent(&link)
            .poll(&AgentHandle("h".into()))
            .is_err());
    }

    #[test]
    fn git_inspector_asks_each_method_with_repo_and_branch() {
        let mut out = FakeOutbound::new(|method, _| match method {
            "git/branchExists" => Ok(json!({"exists": true})),
            "git/commits" => Ok(json!({"commits": ["a1 msg"]})),
            "git/diffFiles" => Ok(json!({"files": ["src/a.rs"]})),
            "git/diffContent" => Ok(json!({"content": "+x"})),
            other => panic!("unexpected {other}"),
        });
        let link = RemoteLink::new(&mut out);
        let git = RemoteGitInspector(&link);
        assert!(git.branch_exists("o/r", "b").unwrap());
        assert_eq!(git.commits("o/r", "b").unwrap(), vec!["a1 msg"]);
        assert_eq!(git.diff_files("o/r", "b").unwrap(), vec!["src/a.rs"]);
        assert_eq!(git.diff_content("o/r", "b").unwrap(), "+x");
        assert!(out
            .calls
            .iter()
            .all(|(_, p)| p == &json!({"repo":"o/r","branch":"b"})));
    }

    #[test]
    fn branch_git_asks_the_adhoc_methods_not_the_live_ones() {
        let mut out = FakeOutbound::new(|method, _| match method {
            "adhoc/git/branchExists" => Ok(json!({"exists": true})),
            "adhoc/git/commits" => Ok(json!({"commits": ["a1 msg"]})),
            "adhoc/git/diffFiles" => Ok(json!({"files": ["src/a.rs"]})),
            "adhoc/git/diffContent" => Ok(json!({"content": "+x"})),
            other => panic!("unexpected {other}"),
        });
        let link = RemoteLink::new(&mut out);
        let git = RemoteBranchGit(&link);
        assert!(git.branch_exists("o/r", "b").unwrap());
        assert_eq!(git.commits("o/r", "b").unwrap(), vec!["a1 msg"]);
        assert_eq!(git.diff_files("o/r", "b").unwrap(), vec!["src/a.rs"]);
        assert_eq!(git.diff_content("o/r", "b").unwrap(), "+x");
    }

    #[test]
    fn pull_requests_map_existing_and_open() {
        let mut out = FakeOutbound::new(|method, params| match method {
            "adhoc/pr/existing" => Ok(json!({"url": null})),
            "adhoc/pr/open" => {
                assert_eq!(params["title"], "[TASK-0000] t");
                assert_eq!(params["base"], "main");
                Ok(json!({"url": "https://example.invalid/pr/1"}))
            }
            other => panic!("unexpected {other}"),
        });
        let link = RemoteLink::new(&mut out);
        let prs = RemotePullRequests(&link);
        assert_eq!(prs.existing("o/r", "b").unwrap(), None);
        let url = prs
            .open(&PrRequest {
                repo: "o/r".into(),
                branch: "b".into(),
                base: "main".into(),
                title: "[TASK-0000] t".into(),
                body: "x".into(),
            })
            .unwrap();
        assert_eq!(url, "https://example.invalid/pr/1");
    }

    #[test]
    fn model_client_uses_model_request() {
        let mut out = FakeOutbound::new(|method, params| {
            assert_eq!(method, "model/request");
            assert_eq!(params["prompt"], "hi");
            Ok(json!({"text":"hello"}))
        });
        let link = RemoteLink::new(&mut out);
        assert_eq!(RemoteModelClient(&link).complete("hi").unwrap(), "hello");
    }

    #[test]
    fn j14_a_blank_model_answer_is_an_error_at_once_and_no_second_call_is_made() {
        for blank in ["", "   ", "\n\t\r\n"] {
            let calls = std::rc::Rc::new(std::cell::Cell::new(0u32));
            let seen = calls.clone();
            let mut out = FakeOutbound::new(move |method, _| {
                assert_eq!(method, "model/request");
                seen.set(seen.get() + 1);
                Ok(json!({ "text": blank }))
            });
            let link = RemoteLink::new(&mut out);
            let err = RemoteModelClient(&link).complete("hi").unwrap_err();
            assert_eq!(err.0, NO_ASSISTANT_OUTPUT, "{blank:?}");
            assert_eq!(calls.get(), 1, "{blank:?}: nothing re-asks the model");
        }
    }
}
