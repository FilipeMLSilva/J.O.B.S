//! Stack classification for the agent roster (Stage K).
//!
//! 2.5.0 (B3/F2b): J.O.B.S ships no stack default agents any more (the Next.js, AWS infrastructure and React Native ones are retired), so
//! no repository is attributed to an agent here. Every repository is `Unhandled`: it is grouped by a plain signature built from its
//! manifests, scaffolded from the generic template, and its build and test commands are asked for, never guessed.
//!
//! Deterministic and file-based: no model, no network, nothing written.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StackId {
    Unhandled,
}

impl StackId {
    /// The default agent that handles this stack: none, a stack is never attributed to a shipped agent.
    pub fn agent_name(self) -> Option<&'static str> {
        match self {
            StackId::Unhandled => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stack {
    pub id: StackId,
    /// For example `node+npm`, `rust`, `python`, `unknown`.
    pub signature: String,
    /// One line per finding, naming the file it came from.
    pub evidence: Vec<String>,
}

fn has(dir: &Path, name: &str) -> bool {
    dir.join(name).is_file()
}

/// The package manager the lockfile names (`pnpm`, `yarn`, `bun`, `npm`); `npm` when there is no lockfile.
pub fn node_manager(dir: &Path) -> &'static str {
    if has(dir, "pnpm-lock.yaml") {
        "pnpm"
    } else if has(dir, "yarn.lock") {
        "yarn"
    } else if has(dir, "bun.lockb") || has(dir, "bun.lock") {
        "bun"
    } else {
        "npm"
    }
}

/// Labels for a repository, so repos can be grouped.
fn unhandled_signature(dir: &Path, evidence: &mut Vec<String>) -> String {
    let mut tokens: Vec<&'static str> = Vec::new();
    let mut note = |t: &'static str, file: &str, evidence: &mut Vec<String>| {
        tokens.push(t);
        evidence.push(format!("{file} present"));
    };
    if has(dir, "package.json") {
        note("node", "package.json", evidence);
    }
    if has(dir, "Cargo.toml") {
        note("rust", "Cargo.toml", evidence);
    }
    if has(dir, "pyproject.toml") || has(dir, "requirements.txt") || has(dir, "setup.py") {
        note("python", "a Python manifest", evidence);
    }
    if has(dir, "go.mod") {
        note("go", "go.mod", evidence);
    }
    if has(dir, "pom.xml") {
        note("java+maven", "pom.xml", evidence);
    }
    if has(dir, "build.gradle.kts") {
        note("kotlin+gradle", "build.gradle.kts", evidence);
    } else if has(dir, "build.gradle") {
        note("java+gradle", "build.gradle", evidence);
    }
    let dotnet = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten().any(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                n.ends_with(".sln") || n.ends_with(".csproj")
            })
        })
        .unwrap_or(false);
    if dotnet {
        note("dotnet", ".NET project", evidence);
    }
    // Every other ecosystem J.O.B.S knows (manifests.rs).
    let more = crate::manifests::ecosystems(dir);
    for e in &more {
        tokens.push(e.token);
        evidence.push(format!("{} present", e.evidence));
    }
    if tokens.is_empty() {
        evidence.push("no known manifest at the top level".into());
        return "unknown".into();
    }
    tokens.sort_unstable();
    tokens.dedup();
    let mut sig = tokens.join("+");
    if sig == "node" {
        sig = format!("node+{}", node_manager(dir));
    }
    sig
}

/// Classify the repository checked out at `dir`. A missing folder is `Unhandled` with signature `unknown`.
pub fn classify(dir: &Path) -> Stack {
    let mut evidence = Vec::new();
    if !dir.is_dir() {
        evidence.push("the repo path does not exist on this machine".into());
        return Stack {
            id: StackId::Unhandled,
            signature: "unknown".into(),
            evidence,
        };
    }
    let signature = unhandled_signature(dir, &mut evidence);
    Stack {
        id: StackId::Unhandled,
        signature,
        evidence,
    }
}

/// Repos that share one signature.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StackGroup {
    pub signature: String,
    pub id: StackId,
    /// The default agent that handles the group, `None` for an unhandled group.
    pub agent: Option<String>,
    pub repos: Vec<String>,
}

/// The result of scanning many repos: which ones a default agent covers, and the unhandled groups.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scan {
    pub attributed: Vec<StackGroup>,
    pub unhandled: Vec<StackGroup>,
}

/// Group `(repo, stack)` pairs by signature. Groups and repos are sorted, so the same input gives the same answer.
pub fn scan(repos: &[(String, Stack)]) -> Scan {
    let mut by: BTreeMap<(String, StackId), Vec<String>> = BTreeMap::new();
    for (repo, st) in repos {
        by.entry((st.signature.clone(), st.id))
            .or_default()
            .push(repo.clone());
    }
    let (mut attributed, mut unhandled) = (Vec::new(), Vec::new());
    for ((signature, id), mut repos) in by {
        repos.sort();
        repos.dedup();
        let g = StackGroup {
            agent: id.agent_name().map(String::from),
            signature,
            id,
            repos,
        };
        if id == StackId::Unhandled {
            unhandled.push(g);
        } else {
            attributed.push(g);
        }
    }
    Scan {
        attributed,
        unhandled,
    }
}
