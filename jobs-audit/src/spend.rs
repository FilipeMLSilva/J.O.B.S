//! The spend log: append-only JSONL, one row per run start, model request or
//! budget breach. Counted units only (requests, characters).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const SECS_PER_DAY: u64 = 86_400;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpendRow {
    pub at: u64,
    pub run_id: String,
    /// `run` (a run began), `call` (one model request) or `breach`.
    pub kind: String,
    #[serde(default)]
    pub in_chars: u64,
    #[serde(default)]
    pub out_chars: u64,
    /// For `call`: whether the model answered. Always true for other kinds.
    #[serde(default = "yes")]
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn yes() -> bool {
    true
}

impl SpendRow {
    pub fn run(at: u64, run_id: &str) -> Self {
        Self::base(at, run_id, "run")
    }
    pub fn call(at: u64, run_id: &str, in_chars: u64, out_chars: u64, ok: bool) -> Self {
        Self {
            in_chars,
            out_chars,
            ok,
            ..Self::base(at, run_id, "call")
        }
    }
    pub fn breach(at: u64, run_id: &str, detail: &str) -> Self {
        Self {
            detail: Some(detail.to_string()),
            ..Self::base(at, run_id, "breach")
        }
    }
    fn base(at: u64, run_id: &str, kind: &str) -> Self {
        Self {
            at,
            run_id: run_id.to_string(),
            kind: kind.to_string(),
            in_chars: 0,
            out_chars: 0,
            ok: true,
            detail: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SpendLog {
    path: PathBuf,
}

impl SpendLog {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn for_storage(storage_path: impl AsRef<Path>) -> Self {
        Self::new(storage_path.as_ref().join("spend.jsonl"))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn append(&self, row: &SpendRow) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let line = serde_json::to_string(row).map_err(std::io::Error::other)?;
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        writeln!(f, "{line}")?;
        f.flush()
    }

    /// Every readable row. A missing file is an empty log; a line that does
    /// not parse is skipped (the second element counts them, so an export can
    /// say how many it could not read rather than pretend).
    pub fn read_all(&self) -> (Vec<SpendRow>, usize) {
        let Ok(text) = fs::read_to_string(&self.path) else {
            return (Vec::new(), 0);
        };
        let mut rows = Vec::new();
        let mut bad = 0;
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            match serde_json::from_str(line) {
                Ok(r) => rows.push(r),
                Err(_) => bad += 1,
            }
        }
        (rows, bad)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SpendTotals {
    pub runs: u64,
    pub requests: u64,
    pub failed_requests: u64,
    pub in_chars: u64,
    pub out_chars: u64,
    pub breaches: u64,
}

pub fn totals<'a>(rows: impl IntoIterator<Item = &'a SpendRow>) -> SpendTotals {
    let mut t = SpendTotals::default();
    for r in rows {
        match r.kind.as_str() {
            "run" => t.runs += 1,
            "call" => {
                t.requests += 1;
                if !r.ok {
                    t.failed_requests += 1;
                }
                t.in_chars += r.in_chars;
                t.out_chars += r.out_chars;
            }
            "breach" => t.breaches += 1,
            _ => {}
        }
    }
    t
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DayUsage {
    pub day: u64,
    pub runs: u64,
    pub requests: u64,
    pub in_chars: u64,
    pub out_chars: u64,
}

/// Usage on the UTC day containing `now` (days are UTC so the count does not
/// shift with the machine's time zone).
pub fn day_usage(log: &SpendLog, now: u64) -> DayUsage {
    let day = now / SECS_PER_DAY;
    let (rows, _) = log.read_all();
    let t = totals(rows.iter().filter(|r| r.at / SECS_PER_DAY == day));
    DayUsage {
        day,
        runs: t.runs,
        requests: t.requests,
        in_chars: t.in_chars,
        out_chars: t.out_chars,
    }
}
