//! C3 (the design notes Stage C): the living plan.
//!
//! A plan is a versioned list of milestones. Rules (each has a named
//! property test in `tests/plan_state.rs`):
//!
//! - R1 `every_change_is_a_version_with_a_reason`: every accepted change
//!   bumps the version by exactly one and records a non-empty reason; a
//!   rejected change (including an empty reason) leaves the plan untouched.
//! - R2 `unstarted_milestones_change_freely`: an unstarted milestone may be
//!   edited or removed at any time.
//! - R3 `started_and_passed_milestones_are_frozen_until_reopened`: an
//!   in-progress, passed or re-run-pending milestone's content can only
//!   change after `reopen`.
//! - R4 `reopen_marks_dependents_for_rerun`: reopening a milestone sends it
//!   back to unstarted and marks every transitive dependent that had
//!   started or passed as `NeedsRerun`; nothing else changes state.
//! - R5 `passed_implies_dependencies_passed`: a milestone is in progress or
//!   passed only while every dependency is passed.
//! - R6 `plan_stays_acyclic`: no operation can create a dependency cycle.
//!
//! Pure and deterministic: no I/O, no clock, no model.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Unstarted,
    InProgress,
    Passed,
    /// A dependency was reopened after this one started or passed.
    NeedsRerun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Milestone {
    pub id: String,
    pub name: String,
    pub breakpoint: String,
    /// Which repo this milestone belongs to (multi-repo plans, C4).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default)]
    pub deps: Vec<String>,
    pub state: State,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionEntry {
    pub version: u32,
    pub reason: String,
    /// Short machine-readable description of the change ("add m1", "reopen m2").
    pub change: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub version: u32,
    pub milestones: Vec<Milestone>,
    pub history: Vec<VersionEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanError {
    EmptyReason,
    UnknownMilestone(String),
    DuplicateId(String),
    /// The milestone has started or passed; it can change only after `reopen`.
    Locked(String, State),
    /// A dependency is not passed yet, or is missing.
    DependencyNotPassed(String, String),
    /// Removing it would orphan a dependent.
    HasDependents(String),
    WouldCycle(String),
    BadTransition(String, State),
}

impl fmt::Display for PlanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PlanError::EmptyReason => write!(f, "a plan change needs a reason"),
            PlanError::UnknownMilestone(id) => write!(f, "no milestone '{id}'"),
            PlanError::DuplicateId(id) => write!(f, "milestone '{id}' already exists"),
            PlanError::Locked(id, s) => {
                write!(f, "milestone '{id}' is {s:?}; reopen it before changing it")
            }
            PlanError::DependencyNotPassed(id, dep) => {
                write!(f, "milestone '{id}' needs '{dep}' to pass first")
            }
            PlanError::HasDependents(id) => {
                write!(
                    f,
                    "milestone '{id}' still has dependents; remove or rewire them first"
                )
            }
            PlanError::WouldCycle(id) => write!(f, "that would make '{id}' depend on itself"),
            PlanError::BadTransition(id, s) => {
                write!(f, "milestone '{id}' cannot do that while {s:?}")
            }
        }
    }
}

impl std::error::Error for PlanError {}

/// What to change in `edit`; `None` leaves the field alone.
#[derive(Debug, Clone, Default)]
pub struct Edit {
    pub name: Option<String>,
    pub breakpoint: Option<String>,
    pub deps: Option<Vec<String>>,
}

/// A milestone to add.
#[derive(Debug, Clone)]
pub struct NewMilestone {
    pub id: String,
    pub name: String,
    pub breakpoint: String,
    pub repo: Option<String>,
    pub deps: Vec<String>,
}

fn need_reason(reason: &str) -> Result<(), PlanError> {
    if reason.trim().is_empty() {
        Err(PlanError::EmptyReason)
    } else {
        Ok(())
    }
}

impl Plan {
    /// Version 1 of a plan, created from `milestones` (all unstarted).
    pub fn create(milestones: Vec<NewMilestone>, reason: &str) -> Result<Plan, PlanError> {
        need_reason(reason)?;
        let mut plan = Plan {
            version: 0,
            milestones: Vec::new(),
            history: Vec::new(),
        };
        // Deps must already exist when a milestone is added, so order matters.
        for m in milestones {
            plan.add_inner(m)?;
        }
        plan.bump(reason, "create");
        Ok(plan)
    }

    pub fn get(&self, id: &str) -> Option<&Milestone> {
        self.milestones.iter().find(|m| m.id == id)
    }

    fn idx(&self, id: &str) -> Result<usize, PlanError> {
        self.milestones
            .iter()
            .position(|m| m.id == id)
            .ok_or_else(|| PlanError::UnknownMilestone(id.to_string()))
    }

    fn bump(&mut self, reason: &str, change: &str) {
        self.version += 1;
        self.history.push(VersionEntry {
            version: self.version,
            reason: reason.trim().to_string(),
            change: change.to_string(),
        });
    }

    fn add_inner(&mut self, m: NewMilestone) -> Result<(), PlanError> {
        if self.get(&m.id).is_some() {
            return Err(PlanError::DuplicateId(m.id));
        }
        for dep in &m.deps {
            self.idx(dep)?;
        }
        self.milestones.push(Milestone {
            id: m.id,
            name: m.name,
            breakpoint: m.breakpoint,
            repo: m.repo,
            deps: dedup(m.deps),
            state: State::Unstarted,
        });
        Ok(())
    }

    /// Add a milestone (always unstarted). It may depend only on existing
    /// milestones, so it cannot create a cycle.
    pub fn add(&mut self, m: NewMilestone, reason: &str) -> Result<(), PlanError> {
        need_reason(reason)?;
        let id = m.id.clone();
        self.add_inner(m)?;
        self.bump(reason, &format!("add {id}"));
        Ok(())
    }

    /// Edit an unstarted milestone (R2); anything else is locked (R3).
    pub fn edit(&mut self, id: &str, edit: Edit, reason: &str) -> Result<(), PlanError> {
        need_reason(reason)?;
        let i = self.idx(id)?;
        let state = self.milestones[i].state;
        if state != State::Unstarted {
            return Err(PlanError::Locked(id.to_string(), state));
        }
        if let Some(deps) = &edit.deps {
            for dep in deps {
                self.idx(dep)?;
                if dep == id || self.reaches(dep, id) {
                    return Err(PlanError::WouldCycle(id.to_string()));
                }
            }
        }
        let m = &mut self.milestones[i];
        if let Some(n) = edit.name {
            m.name = n;
        }
        if let Some(b) = edit.breakpoint {
            m.breakpoint = b;
        }
        if let Some(d) = edit.deps {
            m.deps = dedup(d);
        }
        self.bump(reason, &format!("edit {id}"));
        Ok(())
    }

    /// Remove an unstarted milestone nothing depends on.
    pub fn remove(&mut self, id: &str, reason: &str) -> Result<(), PlanError> {
        need_reason(reason)?;
        let i = self.idx(id)?;
        let state = self.milestones[i].state;
        if state != State::Unstarted {
            return Err(PlanError::Locked(id.to_string(), state));
        }
        if self
            .milestones
            .iter()
            .any(|m| m.deps.iter().any(|d| d == id))
        {
            return Err(PlanError::HasDependents(id.to_string()));
        }
        self.milestones.remove(i);
        self.bump(reason, &format!("remove {id}"));
        Ok(())
    }

    /// Unstarted or needs-rerun -> in progress, once every dependency passed (R5).
    pub fn start(&mut self, id: &str, reason: &str) -> Result<(), PlanError> {
        need_reason(reason)?;
        let i = self.idx(id)?;
        let state = self.milestones[i].state;
        if !matches!(state, State::Unstarted | State::NeedsRerun) {
            return Err(PlanError::BadTransition(id.to_string(), state));
        }
        for dep in &self.milestones[i].deps {
            let ok = self
                .get(dep)
                .map(|d| d.state == State::Passed)
                .unwrap_or(false);
            if !ok {
                return Err(PlanError::DependencyNotPassed(id.to_string(), dep.clone()));
            }
        }
        self.milestones[i].state = State::InProgress;
        self.bump(reason, &format!("start {id}"));
        Ok(())
    }

    /// In progress -> passed.
    pub fn pass(&mut self, id: &str, reason: &str) -> Result<(), PlanError> {
        need_reason(reason)?;
        let i = self.idx(id)?;
        let state = self.milestones[i].state;
        if state != State::InProgress {
            return Err(PlanError::BadTransition(id.to_string(), state));
        }
        self.milestones[i].state = State::Passed;
        self.bump(reason, &format!("pass {id}"));
        Ok(())
    }

    /// Reopen a started/passed milestone (R4): it returns to unstarted (so it
    /// can be edited) and every transitive dependent that had started or
    /// passed is marked `NeedsRerun`. Returns the ids marked for re-run.
    pub fn reopen(&mut self, id: &str, reason: &str) -> Result<Vec<String>, PlanError> {
        need_reason(reason)?;
        let i = self.idx(id)?;
        let state = self.milestones[i].state;
        if state == State::Unstarted {
            return Err(PlanError::BadTransition(id.to_string(), state));
        }
        self.milestones[i].state = State::Unstarted;
        let dependents = self.transitive_dependents(id);
        let mut marked = Vec::new();
        for m in &mut self.milestones {
            if dependents.contains(&m.id) && matches!(m.state, State::InProgress | State::Passed) {
                m.state = State::NeedsRerun;
                marked.push(m.id.clone());
            }
        }
        self.bump(reason, &format!("reopen {id}"));
        Ok(marked)
    }

    /// True when `from` can reach `to` by following dependency edges.
    fn reaches(&self, from: &str, to: &str) -> bool {
        let mut seen = BTreeSet::new();
        let mut stack = vec![from.to_string()];
        while let Some(cur) = stack.pop() {
            if cur == to {
                return true;
            }
            if !seen.insert(cur.clone()) {
                continue;
            }
            if let Some(m) = self.get(&cur) {
                stack.extend(m.deps.iter().cloned());
            }
        }
        false
    }

    /// Every milestone that depends on `id`, directly or not.
    pub fn transitive_dependents(&self, id: &str) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        let mut frontier = vec![id.to_string()];
        while let Some(cur) = frontier.pop() {
            for m in &self.milestones {
                if m.deps.iter().any(|d| d == &cur) && out.insert(m.id.clone()) {
                    frontier.push(m.id.clone());
                }
            }
        }
        out
    }

    /// Milestones waiting to be re-run.
    pub fn needs_rerun(&self) -> Vec<&Milestone> {
        self.milestones
            .iter()
            .filter(|m| m.state == State::NeedsRerun)
            .collect()
    }

    /// Check the structural invariants (R1, R5, R6); used by the property tests.
    pub fn invariant_violation(&self) -> Option<String> {
        if self.history.len() != self.version as usize {
            return Some("history length differs from version".into());
        }
        for (n, h) in self.history.iter().enumerate() {
            if h.version as usize != n + 1 || h.reason.trim().is_empty() {
                return Some(format!("history entry {n} is malformed"));
            }
        }
        for m in &self.milestones {
            if matches!(m.state, State::InProgress | State::Passed) {
                for d in &m.deps {
                    if self.get(d).map(|x| x.state) != Some(State::Passed) {
                        return Some(format!(
                            "{} is {:?} but dependency {d} is not passed",
                            m.id, m.state
                        ));
                    }
                }
            }
            for d in &m.deps {
                if self.get(d).is_none() {
                    return Some(format!("{} depends on missing {d}", m.id));
                }
            }
            if self.transitive_dependents(&m.id).contains(&m.id) {
                return Some(format!("{} is in a cycle", m.id));
            }
        }
        None
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::to_value(self).expect("plan serializes")
    }

    pub fn from_json(v: &serde_json::Value) -> Result<Plan, String> {
        serde_json::from_value(v.clone()).map_err(|e| e.to_string())
    }
}

fn dedup(deps: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for d in deps {
        if !out.contains(&d) {
            out.push(d);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nm(id: &str, deps: &[&str]) -> NewMilestone {
        NewMilestone {
            id: id.into(),
            name: id.into(),
            breakpoint: format!("{id} done"),
            repo: None,
            deps: deps.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn reopen_cascades_to_dependents() {
        let mut p =
            Plan::create(vec![nm("a", &[]), nm("b", &["a"]), nm("c", &["b"])], "init").unwrap();
        for id in ["a", "b"] {
            p.start(id, "go").unwrap();
            p.pass(id, "ok").unwrap();
        }
        let marked = p.reopen("a", "spec changed").unwrap();
        assert_eq!(marked, vec!["b".to_string()]);
        assert_eq!(p.get("a").unwrap().state, State::Unstarted);
        assert_eq!(p.get("c").unwrap().state, State::Unstarted);
        let rename = Edit {
            name: Some("A2".into()),
            ..Edit::default()
        };
        assert!(p.edit("a", rename, "rename").is_ok());
        assert_eq!(p.version, 7);
    }

    #[test]
    fn passed_is_locked() {
        let mut p = Plan::create(vec![nm("a", &[])], "init").unwrap();
        p.start("a", "go").unwrap();
        p.pass("a", "ok").unwrap();
        assert_eq!(
            p.edit("a", Edit::default(), "x"),
            Err(PlanError::Locked("a".into(), State::Passed))
        );
    }
}
