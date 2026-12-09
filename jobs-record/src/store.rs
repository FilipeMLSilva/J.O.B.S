//! The on-disk record store: one JSONL file, one writer -- the single
//! sidecar process is the record's only writer by construction
//! (`extension/src/lock.ts` keeps a second VS Code window from ever
//! spawning a competing sidecar, "Kinks ironed out" #17), so this module
//! needs no file locking of its own. The path is never assumed: it is
//! opened wherever the shell says (the extension's global storage
//! directory, passed over `record/init`), so the record survives a VSIX
//! update the same way the sidecar lock file does (Kink #19).

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use crate::event::Event;

#[derive(Debug)]
pub enum RecordStoreError {
    Io(std::io::Error),
    Json(serde_json::Error),
}

impl fmt::Display for RecordStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RecordStoreError::Io(err) => write!(f, "record store io error: {err}"),
            RecordStoreError::Json(err) => write!(f, "record store json error: {err}"),
        }
    }
}

impl std::error::Error for RecordStoreError {}

impl From<std::io::Error> for RecordStoreError {
    fn from(err: std::io::Error) -> Self {
        RecordStoreError::Io(err)
    }
}

impl From<serde_json::Error> for RecordStoreError {
    fn from(err: serde_json::Error) -> Self {
        RecordStoreError::Json(err)
    }
}

/// An append-only JSONL event log, cached in memory for fast reads.
pub struct RecordStore {
    path: PathBuf,
    events: Vec<Event>,
}

impl RecordStore {
    /// Open (creating if absent) the store at `path`, loading every event
    /// already on disk into memory. A blank line is skipped rather than
    /// treated as corruption -- harmless if one ever ends up in the file --
    /// but a line that fails to parse as an `Event` is a real error: this
    /// crate would rather fail loudly than silently drop recorded history.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, RecordStoreError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }

        let mut events = Vec::new();
        if path.exists() {
            let file = File::open(&path)?;
            for line in BufReader::new(file).lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                events.push(serde_json::from_str(&line)?);
            }
        }

        Ok(Self { path, events })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Append one event: redacted defensively, written to disk and flushed
    /// before this returns, then kept in the in-memory cache.
    pub fn append(&mut self, event: Event) -> Result<(), RecordStoreError> {
        let event = redact(event);
        let line = serde_json::to_string(&event)?;
        let mut file = jobs_resilience::retry_io("record store", || {
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
        })?;
        writeln!(file, "{line}")?;
        file.flush()?;
        self.events.push(event);
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    pub fn all(&self) -> &[Event] {
        &self.events
    }

    pub fn since(&self, cutoff_ms: u64) -> Vec<&Event> {
        self.events.iter().filter(|e| e.at >= cutoff_ms).collect()
    }

    /// Enforce retention: drop every event strictly older than `cutoff_ms`,
    /// rewrite the file to hold only survivors, and return how many were
    /// purged. The whole file is rewritten in one pass via a temp file plus
    /// rename rather than edited in place -- simplest correct thing for a
    /// small text log, and it means a crash mid-purge leaves either the old
    /// file or the new one intact, never a half-written one.
    pub fn purge_before(&mut self, cutoff_ms: u64) -> Result<usize, RecordStoreError> {
        let before = self.events.len();
        let kept: Vec<Event> = self
            .events
            .iter()
            .filter(|e| e.at >= cutoff_ms)
            .cloned()
            .collect();
        let purged = before - kept.len();
        if purged > 0 {
            self.rewrite(&kept)?;
            self.events = kept;
        }
        Ok(purged)
    }

    fn rewrite(&self, events: &[Event]) -> Result<(), RecordStoreError> {
        let tmp_path = self.path.with_extension("jsonl.tmp");
        {
            let mut tmp = File::create(&tmp_path)?;
            for event in events {
                writeln!(tmp, "{}", serde_json::to_string(event)?)?;
            }
            tmp.flush()?;
        }
        jobs_resilience::retry_io("record store", || fs::rename(&tmp_path, &self.path))?;
        Ok(())
    }
}

/// Defense-in-depth: redact anything secret-shaped out of `summary`/`detail`
/// before it ever reaches disk, even though the extension is expected to
/// have masked it already (M2, `extension/src/record/masking.ts`). Whole
/// fields are dropped rather than surgically excised -- this crate has no
/// reliable match-span from `jobs_guard::secrets` to cut around, and losing
/// the surrounding context of one field is a better trade than risking a
/// partial leak from a wrong offset (the same "unavailable rather than
/// fabricated/leaked" trustworthiness rule this lab applies everywhere
/// else).
fn redact(mut event: Event) -> Event {
    event.summary = redact_text(&event.summary);
    event.detail = event.detail.map(|d| redact_text(&d));
    event
}

fn redact_text(text: &str) -> String {
    let matches = jobs_guard::secrets::find_probable_secrets(text);
    if matches.is_empty() {
        return text.to_string();
    }
    let labels: Vec<&str> = matches.iter().map(|m| m.label).collect();
    format!("[REDACTED: {}]", labels.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::{EventKind, Source};

    include!("../tests/support/scratch.rs");

    fn temp_path(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-record-store-test-{}-{name}",
            std::process::id()
        )))
    }

    #[test]
    fn appended_events_are_readable_back_in_order() {
        let dir = temp_path("order");
        let mut store = RecordStore::open(dir.join("record.jsonl")).unwrap();
        store
            .append(Event::new(Source::Git, EventKind::GitCommit, "a", 1))
            .unwrap();
        store
            .append(Event::new(Source::Git, EventKind::GitCommit, "b", 2))
            .unwrap();
        assert_eq!(store.len(), 2);
        assert_eq!(store.all()[0].summary, "a");
        assert_eq!(store.all()[1].summary, "b");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reopening_loads_what_was_persisted() {
        let dir = temp_path("reopen");
        let file_path = dir.join("record.jsonl");
        {
            let mut store = RecordStore::open(&file_path).unwrap();
            store
                .append(Event::new(Source::File, EventKind::FileSave, "x", 1))
                .unwrap();
        }
        let reopened = RecordStore::open(&file_path).unwrap();
        assert_eq!(reopened.len(), 1);
        assert_eq!(reopened.all()[0].summary, "x");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_planted_github_token_is_never_persisted_raw() {
        let dir = temp_path("secret");
        let file_path = dir.join("record.jsonl");
        let mut store = RecordStore::open(&file_path).unwrap();
        let token = format!("ghp_{}", "A".repeat(36));
        store
            .append(Event::new(
                Source::Terminal,
                EventKind::TerminalCommand,
                format!("curl -H \"Authorization: token {token}\" https://api.github.com"),
                1,
            ))
            .unwrap();

        assert!(!store.all()[0].summary.contains(&token));
        let raw = fs::read_to_string(&file_path).unwrap();
        assert!(!raw.contains(&token));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn since_filters_by_cutoff() {
        let dir = temp_path("since");
        let mut store = RecordStore::open(dir.join("record.jsonl")).unwrap();
        store
            .append(Event::new(Source::Chat, EventKind::ChatPrompt, "old", 10))
            .unwrap();
        store
            .append(Event::new(Source::Chat, EventKind::ChatPrompt, "new", 500))
            .unwrap();
        let recent = store.since(100);
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].summary, "new");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn purge_before_drops_old_events_and_is_durable_on_reopen() {
        let dir = temp_path("purge");
        let file_path = dir.join("record.jsonl");
        let mut store = RecordStore::open(&file_path).unwrap();
        store
            .append(Event::new(Source::File, EventKind::FileSave, "old", 1))
            .unwrap();
        store
            .append(Event::new(
                Source::File,
                EventKind::FileSave,
                "recent",
                1_000,
            ))
            .unwrap();

        let purged = store.purge_before(500).unwrap();
        assert_eq!(purged, 1);
        assert_eq!(store.len(), 1);
        assert_eq!(store.all()[0].summary, "recent");

        let reopened = RecordStore::open(&file_path).unwrap();
        assert_eq!(reopened.len(), 1);
        assert_eq!(reopened.all()[0].summary, "recent");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn purge_before_is_a_no_op_when_nothing_is_old_enough() {
        let dir = temp_path("purge-noop");
        let mut store = RecordStore::open(dir.join("record.jsonl")).unwrap();
        store
            .append(Event::new(Source::File, EventKind::FileSave, "a", 1_000))
            .unwrap();
        let purged = store.purge_before(0).unwrap();
        assert_eq!(purged, 0);
        assert_eq!(store.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
