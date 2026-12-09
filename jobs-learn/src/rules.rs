//! The store of approved and removed rules (`learn.json` in the extension's
//! storage directory). It is the single source of truth: the instructions
//! files are rendered *from* it, never parsed back into it.
//!
//! A removed rule leaves a tombstone (id only, text cleared). The analysis
//! skips every known id, and `approve` refuses a tombstoned one, so a removed
//! rule stays removed.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use jobs_context::instructions::lint_rules;
use serde::{Deserialize, Serialize};

use crate::analyze::{Proposal, Scope};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Approved,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Rule {
    pub id: String,
    pub scope: Scope,
    pub mode: String,
    pub repo: Option<String>,
    pub kind: String,
    pub tool: String,
    pub text: String,
    #[serde(default)]
    pub edited: bool,
    pub status: Status,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LearnState {
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub rules: Vec<Rule>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RuleError {
    Removed,
    Unknown,
    Invalid(String),
}

impl std::fmt::Display for RuleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RuleError::Removed => write!(f, "that rule was removed and stays removed"),
            RuleError::Unknown => write!(f, "no such rule"),
            RuleError::Invalid(why) => write!(f, "{why}"),
        }
    }
}

pub struct RuleStore {
    path: PathBuf,
    pub state: LearnState,
}

impl RuleStore {
    pub fn open(path: impl AsRef<Path>) -> std::io::Result<Self> {
        let path = path.as_ref().to_path_buf();
        let state = match fs::read_to_string(&path) {
            Ok(t) => serde_json::from_str(&t).unwrap_or_default(),
            Err(_) => LearnState::default(),
        };
        Ok(Self { path, state })
    }

    fn save(&self) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        fs::write(
            &tmp,
            serde_json::to_string_pretty(&self.state).map_err(std::io::Error::other)?,
        )?;
        fs::rename(&tmp, &self.path)
    }

    /// Ids of every rule ever approved or removed.
    pub fn known_ids(&self) -> HashSet<String> {
        self.state.rules.iter().map(|r| r.id.clone()).collect()
    }

    pub fn set_paused(&mut self, paused: bool) -> std::io::Result<()> {
        self.state.paused = paused;
        self.save()
    }

    /// Record the person's approval of one proposal. A removed rule is refused.
    pub fn approve(&mut self, p: &Proposal) -> Result<(), RuleError> {
        if let Some(r) = self.state.rules.iter().find(|r| r.id == p.id) {
            return match r.status {
                Status::Removed => Err(RuleError::Removed),
                Status::Approved => Ok(()),
            };
        }
        let issues = lint_rules(std::slice::from_ref(&p.text));
        if let Some(i) = issues.into_iter().next() {
            return Err(RuleError::Invalid(i));
        }
        self.state.rules.push(Rule {
            id: p.id.clone(),
            scope: p.scope,
            mode: p.mode.clone(),
            repo: p.repo.clone(),
            kind: p.kind.clone(),
            tool: p.tool.clone(),
            text: p.text.clone(),
            edited: false,
            status: Status::Approved,
        });
        self.save().map_err(|e| RuleError::Invalid(e.to_string()))
    }

    pub fn remove(&mut self, id: &str) -> Result<(), RuleError> {
        let r = self
            .state
            .rules
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or(RuleError::Unknown)?;
        r.status = Status::Removed;
        r.text.clear();
        self.save().map_err(|e| RuleError::Invalid(e.to_string()))
    }

    pub fn edit(&mut self, id: &str, text: &str) -> Result<(), RuleError> {
        let text = text.trim().to_string();
        if let Some(i) = lint_rules(std::slice::from_ref(&text)).into_iter().next() {
            return Err(RuleError::Invalid(i));
        }
        let r = self
            .state
            .rules
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or(RuleError::Unknown)?;
        if r.status == Status::Removed {
            return Err(RuleError::Removed);
        }
        r.text = text;
        r.edited = true;
        self.save().map_err(|e| RuleError::Invalid(e.to_string()))
    }

    pub fn approved(&self) -> impl Iterator<Item = &Rule> {
        self.state
            .rules
            .iter()
            .filter(|r| r.status == Status::Approved)
    }

    /// Texts of approved rules that belong in the global file (not repo-specific).
    pub fn global_texts(&self) -> Vec<String> {
        self.approved()
            .filter(|r| r.scope == Scope::Mode)
            .map(|r| r.text.clone())
            .collect()
    }

    /// Texts of approved rules for one repo (by salted hash).
    pub fn repo_texts(&self, repo_hash: &str) -> Vec<String> {
        self.approved()
            .filter(|r| r.scope == Scope::Repo && r.repo.as_deref() == Some(repo_hash))
            .map(|r| r.text.clone())
            .collect()
    }

    /// Every repo hash that has or had a repo rule (so a removal can be
    /// synced to a repo whose last rule is gone).
    pub fn repo_hashes(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .state
            .rules
            .iter()
            .filter_map(|r| r.repo.clone())
            .collect();
        v.sort();
        v.dedup();
        v
    }
}
