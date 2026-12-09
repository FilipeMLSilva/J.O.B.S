//! E6 / M1: the usage record. Which J.O.B.S tool or command was used, in what
//! context (mode, repo, kind of request), how it ended, and whether the person
//! corrected it. It sits beside the activity record (`store.rs`) in its own
//! JSONL file and does not touch it.
//!
//! The privacy rule is structural, not a scrub: **no free text is ever
//! stored.** Every field is either a closed vocabulary (`mode`, `kind`,
//! `outcome`, `correction`), a validated J.O.B.S identifier (`tool`), or a salted
//! hash (`repo`). A company name, ticket text or path handed to
//! `UsageEvent::sanitized` has nowhere to land, so it cannot leak by
//! construction; `tests/usage_leak.rs` plants such values and checks the file.
//!
//! The repo hash is salted with the store's own path, so it is stable on this
//! machine (the same repo always maps to the same value) but a list of known
//! org or repo names cannot be hashed offline and matched against it.

use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const KINDS: [&str; 9] = [
    "pr_review",
    "story_check",
    "ticket_plan",
    "secret_scan",
    "docs_search",
    "inbox",
    "archive_search",
    "command",
    "other",
];
pub const MODES: [&str; 3] = ["dev", "po", "any"];
pub const OUTCOMES: [&str; 4] = ["ok", "refused", "failed", "declined"];
/// What the person did to a result: undid it, answered "Other" instead of a
/// proposed option, or rejected a draft.
pub const CORRECTIONS: [&str; 3] = ["undo", "other_answer", "rejected_draft"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageEvent {
    pub at: u64,
    pub tool: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub repo: Option<String>,
    pub kind: String,
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub correction: Option<String>,
}

/// What the caller hands over: raw strings, none of which are stored as given.
#[derive(Debug, Clone, Default)]
pub struct RawUsage<'a> {
    pub at: u64,
    pub tool: &'a str,
    pub mode: &'a str,
    pub repo: Option<&'a str>,
    pub kind: &'a str,
    pub outcome: &'a str,
    pub correction: Option<&'a str>,
}

fn pick(value: &str, allowed: &[&str], fallback: &str) -> String {
    let v = value.trim().to_ascii_lowercase();
    if allowed.contains(&v.as_str()) {
        v
    } else {
        fallback.to_string()
    }
}

/// A J.O.B.S tool or command id: `jobs_reviewDraft`, `jobs.openInbox`. Anything
/// else (including a long or odd string that could carry a value) becomes
/// `unknown`.
fn clean_tool(raw: &str) -> String {
    let t = raw.trim();
    let ok = t.len() <= 48
        && t.len() > 5
        && (t.starts_with("jobs_") || t.starts_with("jobs."))
        && t.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.');
    if ok {
        t.to_string()
    } else {
        "unknown".to_string()
    }
}

fn fnv64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// `r` plus 10 hex digits of a salted FNV-1a hash of the normalised repo
/// identifier (a path or `owner/name`; case, slashes and a trailing slash do
/// not matter).
pub fn repo_hash(salt: &str, raw: &str) -> String {
    let norm = raw
        .trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    format!(
        "r{:010x}",
        fnv64(&format!("{salt}|{norm}")) & 0xff_ffff_ffff
    )
}

impl UsageEvent {
    pub fn sanitized(salt: &str, raw: &RawUsage) -> UsageEvent {
        UsageEvent {
            at: raw.at,
            tool: clean_tool(raw.tool),
            mode: pick(raw.mode, &MODES, "any"),
            repo: raw
                .repo
                .filter(|r| !r.trim().is_empty())
                .map(|r| repo_hash(salt, r)),
            kind: pick(raw.kind, &KINDS, "other"),
            outcome: pick(raw.outcome, &OUTCOMES, "ok"),
            correction: raw.correction.and_then(|c| {
                let c = c.trim().to_ascii_lowercase();
                CORRECTIONS.contains(&c.as_str()).then_some(c)
            }),
        }
    }

    /// A use the person did not push back on.
    pub fn is_positive(&self) -> bool {
        self.outcome == "ok" && self.correction.is_none()
    }
}

/// Append-only JSONL usage log, cached in memory.
pub struct UsageStore {
    path: PathBuf,
    salt: String,
    events: Vec<UsageEvent>,
}

impl UsageStore {
    /// A line that does not parse is skipped (a usage log is advisory; losing
    /// one line must not stop the sidecar).
    pub fn open(path: impl AsRef<Path>) -> std::io::Result<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut events = Vec::new();
        if path.exists() {
            for line in BufReader::new(fs::File::open(&path)?).lines() {
                if let Ok(e) = serde_json::from_str::<UsageEvent>(&line?) {
                    events.push(e);
                }
            }
        }
        let salt = path
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase();
        Ok(Self { path, salt, events })
    }

    pub fn repo_hash(&self, raw: &str) -> String {
        repo_hash(&self.salt, raw)
    }

    pub fn record(&mut self, raw: &RawUsage) -> std::io::Result<UsageEvent> {
        let e = UsageEvent::sanitized(&self.salt, raw);
        let line = serde_json::to_string(&e).map_err(std::io::Error::other)?;
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        writeln!(f, "{line}")?;
        f.flush()?;
        self.events.push(e.clone());
        Ok(e)
    }

    pub fn all(&self) -> &[UsageEvent] {
        &self.events
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Drop events older than `cutoff_ms` (same retention window as the
    /// activity record) and rewrite the file. Returns how many were dropped.
    pub fn purge_before(&mut self, cutoff_ms: u64) -> std::io::Result<usize> {
        let before = self.events.len();
        self.events.retain(|e| e.at >= cutoff_ms);
        let dropped = before - self.events.len();
        if dropped > 0 {
            let tmp = self.path.with_extension("jsonl.tmp");
            let mut f = fs::File::create(&tmp)?;
            for e in &self.events {
                writeln!(
                    f,
                    "{}",
                    serde_json::to_string(e).map_err(std::io::Error::other)?
                )?;
            }
            f.flush()?;
            drop(f);
            fs::rename(&tmp, &self.path)?;
        }
        Ok(dropped)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_text_has_nowhere_to_land() {
        let raw = RawUsage {
            at: 1,
            tool: "AcmeCorp secret tool",
            mode: "Acme mode",
            repo: Some("C:\\Work\\AcmeCorp\\payments"),
            kind: "acme-internal",
            outcome: "boom acme",
            correction: Some("they typed acme here"),
        };
        let e = UsageEvent::sanitized("s", &raw);
        let json = serde_json::to_string(&e).unwrap().to_ascii_lowercase();
        assert!(!json.contains("acme") && !json.contains("payments"));
        assert_eq!(e.tool, "unknown");
        assert_eq!(e.kind, "other");
        assert!(e.correction.is_none());
        assert!(e.repo.unwrap().starts_with('r'));
    }

    #[test]
    fn repo_hash_is_stable_across_spelling_and_salted() {
        assert_eq!(
            repo_hash("a", "C:\\Work\\Repo\\"),
            repo_hash("a", "c:/work/repo")
        );
        assert_ne!(repo_hash("a", "x"), repo_hash("b", "x"));
    }
}
