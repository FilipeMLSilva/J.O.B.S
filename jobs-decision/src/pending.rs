//! The pending-decisions store: what's currently waiting on a human. Unlike
//! [`crate::Ledger`] this is a mutable set, not an append-only log — an item
//! leaves it the moment it's answered — so it's kept as one small JSON file
//! (an array), rewritten atomically (temp file + rename) on every change,
//! the same durability approach `RecordStore::purge_before` uses in
//! jobs-record.
//!
//! This is the file A7's restart breakpoint actually exercises: "Pending
//! decisions are persisted, so they survive a restart" means *this* file
//! surviving a killed sidecar and being re-read by a fresh `PendingStore`
//! opened at the same path.

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug)]
pub enum PendingError {
    Io(std::io::Error),
    Json(serde_json::Error),
}

impl fmt::Display for PendingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PendingError::Io(err) => write!(f, "pending store io error: {err}"),
            PendingError::Json(err) => write!(f, "pending store json error: {err}"),
        }
    }
}

impl std::error::Error for PendingError {}

impl From<std::io::Error> for PendingError {
    fn from(err: std::io::Error) -> Self {
        PendingError::Io(err)
    }
}

impl From<serde_json::Error> for PendingError {
    fn from(err: serde_json::Error) -> Self {
        PendingError::Json(err)
    }
}

/// One pending stop. `payload` carries the full `Decision`/`Approval` value
/// serialised as JSON (this crate has no dependency on `jobs-pipeline`'s
/// types — see the crate doc's layering note) — enough for a fresh process
/// to render it again or resume it without needing anything that lived only
/// in the process that raised it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingItem {
    pub id: String,
    pub ticket_id: String,
    /// "decision" | "approval".
    pub kind: String,
    pub payload: serde_json::Value,
    pub raised_at: u64,
}

pub struct PendingStore {
    path: PathBuf,
    items: Vec<PendingItem>,
}

impl PendingStore {
    /// Open (creating if absent) the store at `path`. An absent or empty
    /// file loads as zero pending items, never an error — the first ever
    /// run has nothing pending yet.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, PendingError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }

        let items = if path.exists() {
            let raw = fs::read_to_string(&path)?;
            if raw.trim().is_empty() {
                Vec::new()
            } else {
                serde_json::from_str(&raw)?
            }
        } else {
            Vec::new()
        };

        Ok(Self { path, items })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn list(&self) -> &[PendingItem] {
        &self.items
    }

    pub fn get(&self, id: &str) -> Option<&PendingItem> {
        self.items.iter().find(|i| i.id == id)
    }

    pub fn for_ticket(&self, ticket_id: &str) -> Vec<&PendingItem> {
        self.items
            .iter()
            .filter(|i| i.ticket_id == ticket_id)
            .collect()
    }

    /// Insert or replace (by `id`) a pending item, then persist.
    pub fn insert(&mut self, item: PendingItem) -> Result<(), PendingError> {
        self.items.retain(|i| i.id != item.id);
        self.items.push(item);
        self.persist()
    }

    /// Remove a pending item by id (a human answered it), then persist.
    /// Returns the removed item, if any was pending under that id.
    pub fn remove(&mut self, id: &str) -> Result<Option<PendingItem>, PendingError> {
        let idx = self.items.iter().position(|i| i.id == id);
        let removed = idx.map(|i| self.items.remove(i));
        if removed.is_some() {
            self.persist()?;
        }
        Ok(removed)
    }

    fn persist(&self) -> Result<(), PendingError> {
        let tmp_path = self.path.with_extension("json.tmp");
        let body = serde_json::to_string_pretty(&self.items)?;
        jobs_resilience::retry_io("pending decisions", || fs::write(&tmp_path, &body))?;
        jobs_resilience::retry_io("pending decisions", || fs::rename(&tmp_path, &self.path))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn temp_path(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-decision-pending-test-{}-{name}",
            std::process::id()
        )))
    }

    fn item(id: &str, ticket_id: &str) -> PendingItem {
        PendingItem {
            id: id.to_string(),
            ticket_id: ticket_id.to_string(),
            kind: "decision".to_string(),
            payload: serde_json::json!({ "question": "what next?" }),
            raised_at: 1000,
        }
    }

    #[test]
    fn opening_an_absent_file_starts_empty() {
        let dir = temp_path("absent");
        let store = PendingStore::open(dir.join("pending.json")).unwrap();
        assert!(store.list().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inserted_items_are_listed_and_gettable() {
        let dir = temp_path("insert");
        let mut store = PendingStore::open(dir.join("pending.json")).unwrap();
        store.insert(item("d1", "T-1")).unwrap();
        assert_eq!(store.list().len(), 1);
        assert!(store.get("d1").is_some());
        assert!(store.get("nope").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inserting_the_same_id_twice_replaces_rather_than_duplicates() {
        let dir = temp_path("replace");
        let mut store = PendingStore::open(dir.join("pending.json")).unwrap();
        store.insert(item("d1", "T-1")).unwrap();
        let mut updated = item("d1", "T-1");
        updated.raised_at = 2000;
        store.insert(updated).unwrap();
        assert_eq!(store.list().len(), 1);
        assert_eq!(store.get("d1").unwrap().raised_at, 2000);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_an_item_drops_it_and_returns_it() {
        let dir = temp_path("remove");
        let mut store = PendingStore::open(dir.join("pending.json")).unwrap();
        store.insert(item("d1", "T-1")).unwrap();
        let removed = store.remove("d1").unwrap();
        assert!(removed.is_some());
        assert!(store.list().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_a_missing_id_is_a_clean_none_not_an_error() {
        let dir = temp_path("remove-missing");
        let mut store = PendingStore::open(dir.join("pending.json")).unwrap();
        let removed = store.remove("nope").unwrap();
        assert!(removed.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    /// The A7 restart breakpoint's mechanics, at the store level: reopening
    /// from the same path after the original `PendingStore` value is
    /// dropped ("the sidecar was killed") still sees what was inserted.
    #[test]
    fn reopening_after_being_dropped_still_sees_pending_items() {
        let dir = temp_path("reopen");
        let file_path = dir.join("pending.json");
        {
            let mut store = PendingStore::open(&file_path).unwrap();
            store.insert(item("d1", "T-1")).unwrap();
            // `store` is dropped here — simulates the sidecar process
            // ending with the item still pending.
        }
        let reopened = PendingStore::open(&file_path).unwrap();
        assert_eq!(reopened.list().len(), 1);
        assert_eq!(reopened.get("d1").unwrap().ticket_id, "T-1");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn for_ticket_filters_to_that_ticket_only() {
        let dir = temp_path("filter");
        let mut store = PendingStore::open(dir.join("pending.json")).unwrap();
        store.insert(item("d1", "T-1")).unwrap();
        store.insert(item("d2", "T-2")).unwrap();
        let for_t1 = store.for_ticket("T-1");
        assert_eq!(for_t1.len(), 1);
        assert_eq!(for_t1[0].id, "d1");
        let _ = fs::remove_dir_all(&dir);
    }
}
