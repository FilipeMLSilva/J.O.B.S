//! A retry or a fallback that happens in a crate which cannot write a report leaves a note here; jobs-core drains the notes
//! after each request and writes one sanitised report per note (`jobs-core/src/recovery.rs`). Bounded, so a loop that
//! fails for ever cannot grow it without end.

use std::sync::Mutex;

/// A note is the same closed description a report is made from: `kind` is one of jobs-core's `recovery::KINDS`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Note {
    pub kind: &'static str,
    /// `recovered`, `fell-back` or `gave-up`.
    pub outcome: &'static str,
    pub attempts: u32,
    /// A command word or a store name (`pending decisions`): never a path.
    pub subject: String,
    /// One of jobs-core's `recovery::VIAS`.
    pub via: &'static str,
    /// The raw error text; the report redacts and cuts it.
    pub sample: String,
}

const MAX_NOTES: usize = 200;

static NOTES: Mutex<Vec<Note>> = Mutex::new(Vec::new());

pub fn note(n: Note) {
    if let Ok(mut v) = NOTES.lock() {
        if v.len() < MAX_NOTES {
            v.push(n);
        }
    }
}

/// Take every note left so far.
pub fn drain() -> Vec<Note> {
    NOTES
        .lock()
        .map(|mut v| std::mem::take(&mut *v))
        .unwrap_or_default()
}
