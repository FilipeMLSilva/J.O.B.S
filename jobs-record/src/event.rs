//! One recorded unit of activity captured by the local record
//! (the design notes, milestone B3). `Source` names where an event came
//! from; `EventKind` narrows further, including the two explicit control
//! signals -- `Pause` and `Resume` -- the segmenter (`crate::segment`) uses
//! to tell a deliberate pause from ordinary idle time ("Kinks ironed out"
//! #15-19: "pause = marked gap, never an idle day").

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    File,
    Git,
    Terminal,
    /// A prompt sent to `@vision` specifically -- Copilot Chat with other
    /// participants is unreadable by an extension, so nothing else ever
    /// reaches this source (Kink #15).
    Chat,
    /// The pause/resume control signal itself -- not tied to a file, a
    /// repo, a terminal or a chat.
    Session,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    FileOpen,
    FileSave,
    GitBranch,
    GitCommit,
    TerminalCommand,
    /// A terminal without shell-integration support: recorded explicitly so
    /// the gap it leaves in the record reads "not observable", never as
    /// idle time (Kink #16).
    TerminalNotObservable,
    ChatPrompt,
    Pause,
    Resume,
}

/// One recorded unit of activity. `at` is Unix milliseconds -- millisecond
/// resolution matters once many synthetic events can legitimately share the
/// same second (the M3 soak test pushes 10,000 through in a tight loop).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Event {
    pub source: Source,
    pub kind: EventKind,
    /// Short, human-readable description. Never raw secret material -- see
    /// `RecordStore::append`'s defensive redaction and, upstream of this
    /// crate, the extension's own masking (`extension/src/record/masking.ts`,
    /// M2).
    pub summary: String,
    pub at: u64,
    /// Free-form extra detail (e.g. a file path alongside a summary).
    /// Optional because not every event kind has more to say than `summary`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub detail: Option<String>,
}

impl Event {
    pub fn new(source: Source, kind: EventKind, summary: impl Into<String>, at: u64) -> Self {
        Self {
            source,
            kind,
            summary: summary.into(),
            at,
            detail: None,
        }
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_through_json() {
        let event = Event::new(Source::Git, EventKind::GitCommit, "abc123", 1_000)
            .with_detail("fix: something");
        let json = serde_json::to_string(&event).unwrap();
        assert!(json.contains("\"source\":\"git\""));
        assert!(json.contains("\"kind\":\"git_commit\""));
        let back: Event = serde_json::from_str(&json).unwrap();
        assert_eq!(back, event);
    }

    #[test]
    fn detail_is_omitted_from_json_when_absent() {
        let event = Event::new(Source::File, EventKind::FileSave, "main.rs", 1);
        let json = serde_json::to_string(&event).unwrap();
        assert!(!json.contains("detail"));
    }
}
