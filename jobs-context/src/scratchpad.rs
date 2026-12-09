//! D7 scratchpad: one small JSON file per run, `<storage>/scratchpad/<run>.json`.
//! It records what the context cap dropped (label, sizes, a hash) and any
//! short notes a stage chose to remember. Dropped text itself is never
//! stored: the pad is a map of what was lost, not a second copy of it.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PadEntry {
    pub seq: u64,
    /// `dropped` (the cap trimmed something) or `note` (a stage's own memory).
    pub kind: String,
    pub key: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scratchpad {
    pub run_id: String,
    pub entries: Vec<PadEntry>,
}

/// Notes longer than this are cut: the pad stays small by construction.
pub const MAX_NOTE_CHARS: usize = 500;

impl Scratchpad {
    pub fn new(run_id: &str) -> Self {
        Self {
            run_id: run_id.to_string(),
            entries: Vec::new(),
        }
    }

    fn push(&mut self, kind: &str, key: &str, detail: String) {
        let seq = self.entries.len() as u64 + 1;
        self.entries.push(PadEntry {
            seq,
            kind: kind.to_string(),
            key: key.to_string(),
            detail,
        });
    }

    pub fn record_dropped(&mut self, key: &str, detail: &str) {
        self.push("dropped", key, detail.to_string());
    }

    /// Remember a short note. Refused (returns false) when the text has a
    /// probable secret in it; truncated to [`MAX_NOTE_CHARS`] otherwise.
    pub fn remember(&mut self, key: &str, text: &str) -> bool {
        if jobs_guard::secrets::contains_probable_secret(text) {
            return false;
        }
        let cut: String = text.chars().take(MAX_NOTE_CHARS).collect();
        self.push("note", key, cut);
        true
    }

    /// Latest note for `key`.
    pub fn recall(&self, key: &str) -> Option<&str> {
        self.entries
            .iter()
            .rev()
            .find(|e| e.kind == "note" && e.key == key)
            .map(|e| e.detail.as_str())
    }

    pub fn dropped_count(&self) -> usize {
        self.entries.iter().filter(|e| e.kind == "dropped").count()
    }

    /// A short human summary of what was dropped in this run.
    pub fn summary(&self) -> String {
        let n = self.dropped_count();
        if n == 0 {
            return "Nothing was dropped by the context cap in this run.".to_string();
        }
        let mut lines = vec![format!(
            "The context cap dropped content {n} time(s) in this run:"
        )];
        for e in self.entries.iter().filter(|e| e.kind == "dropped") {
            lines.push(format!("- {}: {}", e.key, e.detail));
        }
        lines.join("\n")
    }

    pub fn path_for(dir: &Path, run_id: &str) -> PathBuf {
        let safe: String = run_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        dir.join(format!("{safe}.json"))
    }

    pub fn save(&self, dir: &Path) -> std::io::Result<PathBuf> {
        fs::create_dir_all(dir)?;
        let path = Self::path_for(dir, &self.run_id);
        let text = serde_json::to_string_pretty(self).map_err(std::io::Error::other)?;
        fs::write(&path, text)?;
        Ok(path)
    }

    pub fn load(dir: &Path, run_id: &str) -> std::io::Result<Self> {
        let text = fs::read_to_string(Self::path_for(dir, run_id))?;
        serde_json::from_str(&text).map_err(std::io::Error::other)
    }
}

/// `<storage>/scratchpad/`.
pub fn scratchpad_dir(storage_path: &str) -> PathBuf {
    Path::new(storage_path).join("scratchpad")
}
