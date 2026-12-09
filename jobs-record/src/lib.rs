//! jobs-record: the local record's local record (the design notes, milestone
//! B3). Raw `Event`s (file, git, terminal, chat/`@vision`, plus the explicit
//! pause/resume control signal) are appended to a `RecordStore` -- one JSONL
//! file, one writer, opened wherever the shell (the extension) says so the
//! record survives a VSIX update -- and `segment::segment` resolves them
//! into `Episode`s and classified `Gap`s on read, following VISION's record
//! contract read as a spec (`events -> episodes -> threads`; pause is a
//! marked gap, never an idle day, per "Kinks ironed out" #15-19 in
//! the design notes). `retention` enforces the 90-day content window; the
//! decision ledger keeps its own, longer window elsewhere and is not this
//! crate's concern (Kink #18). `briefing::build_briefing` (milestone B4)
//! reads that same record to build the on-open briefing, entirely offline.

pub mod briefing;
pub mod event;
pub mod retention;
pub mod segment;
pub mod store;
pub mod usage;

pub use briefing::{
    build_briefing, Briefing, LeftOff, NotRecordedGap, NotRecordedReason, OpenThread, ProjectTime,
};
pub use event::{Event, EventKind, Source};
pub use retention::{retention_cutoff_ms, DEFAULT_RETENTION_DAYS};
pub use segment::{segment, Episode, Gap, GapKind, Segmentation};
pub use store::{RecordStore, RecordStoreError};
pub use usage::{repo_hash, RawUsage, UsageEvent, UsageStore};
