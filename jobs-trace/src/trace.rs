//! The trace data model, its sanitized on-disk form, and the store.
//!
//! In memory a trace carries every port output in full (that is what makes a
//! replay exact). On disk it carries the sanitized form: each event keeps its
//! SHA-256 input/output hashes and a sanitized preview; the raw output is
//! written only if the sanitizer would not change it (`redacted: false`).
//! An event whose output had company data or a secret in it is written with
//! `output: null, redacted: true`, and a replay from disk refuses it
//! (`ReplayError::Redacted`) rather than invent the value.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_incident::sanitize::{KnownValues, Redactor};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::hash::sha256_hex;

pub const TRACE_VERSION: u32 = 1;
const PREVIEW_MAX: usize = 240;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TraceEvent {
    pub seq: u64,
    /// `ticket.fetch`, `model.complete`, `agent.assign`, `agent.poll`,
    /// `git.branch_exists`, `git.commits`, `git.diff_files`,
    /// `git.diff_content`, or `check` for a pure deterministic check.
    pub port: String,
    pub input_hash: String,
    pub input_preview: String,
    /// `{"ok": <value>}` or `{"err": "<message>"}`; `None` when redacted on disk.
    pub output: Option<Value>,
    pub output_hash: String,
    pub output_preview: String,
    pub redacted: bool,
    /// Kill-switch state immediately after the call returned.
    pub cancelled_after: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunResult {
    /// `dev_pipeline`, `decision_gate` or `checks`.
    pub kind: String,
    /// Debug rendering of the outcome (raw in memory; sanitized on disk).
    pub outcome: String,
    pub outcome_hash: String,
    pub steps: Vec<String>,
    /// Hash of every step, raw: lets a sanitized trace still be compared.
    pub step_hashes: Vec<String>,
    pub resume_outcome: Option<String>,
    pub resume_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdhocMeta {
    pub key: String,
    pub repo: String,
    pub branch: String,
    pub base: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Trace {
    pub version: u32,
    pub run_id: String,
    pub ticket_id: String,
    pub max_poll_attempts: usize,
    pub cancelled_at_start: bool,
    /// Answer given to a decision stop during the run, if any.
    pub resume_option: Option<u8>,
    pub sanitized: bool,
    /// Set when sanitizing had to rewrite `ticket_id` (it is a tracker key).
    #[serde(default)]
    pub ticket_id_redacted: bool,
    /// Start point of an ad-hoc (`run_from_branch`) run.
    #[serde(default)]
    pub adhoc: Option<AdhocMeta>,
    /// Expose Mechanism: the exposed-folder files this run used in edited form, with
    /// their SHA-256 (the bridge from a runtime result back to source).
    #[serde(default)]
    pub overrides: Vec<jobs_expose::OverrideRef>,
    /// Things worth knowing about how the run started that are not port calls (the ticket lock was reclaimed from a dead run).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    pub events: Vec<TraceEvent>,
    pub result: RunResult,
}

impl Trace {
    pub fn port_calls(&self) -> usize {
        self.events.iter().filter(|e| e.port != "check").count()
    }

    pub fn redacted_events(&self) -> usize {
        self.events.iter().filter(|e| e.redacted).count()
    }

    /// The form that may be written to disk. Idempotent.
    pub fn sanitized(&self) -> Trace {
        let mut red = Redactor::new(KnownValues::default());
        let mut out = self.clone();
        out.sanitized = true;
        out.run_id = safe_id(&self.run_id);
        out.ticket_id = red.redact(&self.ticket_id);
        out.ticket_id_redacted = out.ticket_id != self.ticket_id;
        if let Some(a) = &mut out.adhoc {
            for f in [
                &mut a.key,
                &mut a.repo,
                &mut a.branch,
                &mut a.base,
                &mut a.title,
            ] {
                let r = red.redact(f);
                if r != *f {
                    out.ticket_id_redacted = true;
                    *f = r;
                }
            }
        }
        for e in &mut out.events {
            e.input_preview = red.redact(&e.input_preview);
            e.output_preview = red.redact(&e.output_preview);
            if let Some(v) = &e.output {
                let raw = v.to_string();
                if red.redact(&raw) != raw {
                    e.output = None;
                    e.redacted = true;
                }
            }
        }
        out.result.outcome = red.redact(&self.result.outcome);
        out.result.steps = self.result.steps.iter().map(|s| red.redact(s)).collect();
        out.result.resume_outcome = self.result.resume_outcome.as_ref().map(|s| red.redact(s));
        out
    }
}

pub fn preview(text: &str) -> String {
    let mut s: String = text.chars().take(PREVIEW_MAX).collect();
    if text.chars().count() > PREVIEW_MAX {
        s.push_str("...");
    }
    s
}

pub fn hash_text(text: &str) -> String {
    format!("sha256:{}", sha256_hex(text.as_bytes()))
}

/// A run id usable as a file name: `[A-Za-z0-9_-]` only.
pub fn safe_id(id: &str) -> String {
    let s: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.is_empty() {
        "run".to_string()
    } else {
        s
    }
}

#[derive(Debug)]
pub enum StoreError {
    Io(String),
    Parse(String),
    UnsupportedVersion(u32),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Io(m) => write!(f, "trace store I/O error: {m}"),
            StoreError::Parse(m) => write!(f, "trace parse error: {m}"),
            StoreError::UnsupportedVersion(v) => write!(f, "unsupported trace version {v}"),
        }
    }
}

impl std::error::Error for StoreError {}

/// `<globalStorage>/traces/`.
pub fn traces_dir(storage_path: &str) -> PathBuf {
    Path::new(storage_path).join("traces")
}

pub struct TraceStore {
    dir: PathBuf,
}

impl TraceStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn for_storage(storage_path: &str) -> Self {
        Self::new(traces_dir(storage_path))
    }

    pub fn path_for(&self, run_id: &str) -> PathBuf {
        self.dir.join(format!("{}.trace.json", safe_id(run_id)))
    }

    /// Always writes the sanitized form; a raw trace never reaches disk.
    pub fn save(&self, trace: &Trace) -> Result<PathBuf, StoreError> {
        fs::create_dir_all(&self.dir).map_err(|e| StoreError::Io(e.to_string()))?;
        let path = self.path_for(&trace.run_id);
        let text = serde_json::to_string_pretty(&trace.sanitized())
            .map_err(|e| StoreError::Parse(e.to_string()))?;
        jobs_resilience::retry_io("run trace", || fs::write(&path, &text))
            .map_err(|e| StoreError::Io(e.to_string()))?;
        Ok(path)
    }

    pub fn load(&self, run_id: &str) -> Result<Trace, StoreError> {
        let text =
            fs::read_to_string(self.path_for(run_id)).map_err(|e| StoreError::Io(e.to_string()))?;
        let t: Trace = serde_json::from_str(&text).map_err(|e| StoreError::Parse(e.to_string()))?;
        if t.version != TRACE_VERSION {
            return Err(StoreError::UnsupportedVersion(t.version));
        }
        Ok(t)
    }

    /// Run ids present, sorted.
    pub fn list(&self) -> Vec<String> {
        let mut ids: Vec<String> = fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                e.file_name()
                    .to_str()
                    .and_then(|n| n.strip_suffix(".trace.json"))
                    .map(str::to_string)
            })
            .collect();
        ids.sort();
        ids
    }
}
