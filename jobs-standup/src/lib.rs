//! jobs-standup: C6 of the design notes Stage C, "standup summary and Jira
//! worklog, each entry approved".
//!
//! [`build`] turns the recorded editor activity (`jobs-record` events) and the
//! decision ledger into a standup summary and a list of proposed worklog
//! entries. It is deterministic and calls no model: time comes from the
//! record's own episodes (a pause or an idle gap is never counted), and a
//! stretch is attributed to a ticket only when the branch or a commit message
//! names one. Whatever cannot be attributed is reported as unattributed, never
//! guessed. Nothing here posts anything; the entries are proposals that the
//! sidecar puts behind one approval popup each.

mod build;
mod keys;
mod time;

pub use build::{build, Standup, Window, WorklogEntry};
pub use keys::keys_in;
pub use time::{format_duration, iso_utc_ms};
