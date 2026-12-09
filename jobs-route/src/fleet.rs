//! Fleet view: one status row per repo, derived from the plan alone.

use jobs_plan::{Plan, State};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RepoState {
    /// Every milestone passed.
    Done,
    /// Something is in progress.
    Active,
    /// Something needs a re-run after an upstream reopen.
    NeedsRerun,
    /// Nothing started and an upstream repo has not landed.
    Blocked,
    /// Nothing started, nothing blocking.
    Waiting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
    pub repo: String,
    pub state: RepoState,
    pub passed: usize,
    pub total: usize,
    /// Upstream repos whose PR milestone has not passed.
    pub blocked_on: Vec<String>,
}

pub fn fleet_view(plan: &Plan) -> Vec<RepoStatus> {
    let mut repos: Vec<String> = Vec::new();
    for m in &plan.milestones {
        if let Some(r) = &m.repo {
            if !repos.contains(r) {
                repos.push(r.clone());
            }
        }
    }
    repos
        .into_iter()
        .map(|repo| {
            let mine: Vec<_> = plan
                .milestones
                .iter()
                .filter(|m| m.repo.as_deref() == Some(repo.as_str()))
                .collect();
            let passed = mine.iter().filter(|m| m.state == State::Passed).count();
            let mut blocked_on: Vec<String> = Vec::new();
            for m in &mine {
                for d in &m.deps {
                    if let Some(dm) = plan.get(d) {
                        if dm.repo.as_deref() != Some(repo.as_str()) && dm.state != State::Passed {
                            if let Some(r) = &dm.repo {
                                if !blocked_on.contains(r) {
                                    blocked_on.push(r.clone());
                                }
                            }
                        }
                    }
                }
            }
            let any = |s: State| mine.iter().any(|m| m.state == s);
            let state = if passed == mine.len() {
                RepoState::Done
            } else if any(State::NeedsRerun) {
                RepoState::NeedsRerun
            } else if any(State::InProgress) || passed > 0 {
                RepoState::Active
            } else if !blocked_on.is_empty() {
                RepoState::Blocked
            } else {
                RepoState::Waiting
            };
            RepoStatus {
                repo,
                state,
                passed,
                total: mine.len(),
                blocked_on,
            }
        })
        .collect()
}
