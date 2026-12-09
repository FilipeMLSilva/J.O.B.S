use std::collections::{BTreeMap, BTreeSet};

use jobs_decision::LedgerRow;
use jobs_record::{segment, Event, EventKind};

use crate::keys::keys_in;
use crate::time::{format_duration, iso_utc_ms};

/// Unexplained silence longer than this ends an episode (the same default
/// `record/episodes` uses), so idle time is never billed to a ticket.
pub const IDLE_THRESHOLD_SECS: u64 = 15 * 60;

const COMMENT_MAX: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub since_ms: u64,
    pub until_ms: u64,
}

/// One proposed worklog entry: recorded active time attributed to one ticket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorklogEntry {
    pub key: String,
    pub started_ms: u64,
    pub minutes: u64,
    pub comment: String,
}

impl WorklogEntry {
    pub fn time_spent(&self) -> String {
        format_duration(self.minutes)
    }

    pub fn started_iso(&self) -> String {
        iso_utc_ms(self.started_ms)
    }

    /// The text a draft is identified by: the same entry always gives the
    /// same text, so a repeated "Log work" never stacks a second popup.
    pub fn identity(&self) -> String {
        format!(
            "{}|{}|{}|{}",
            self.key, self.started_ms, self.minutes, self.comment
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Standup {
    pub entries: Vec<WorklogEntry>,
    pub unattributed_minutes: u64,
    /// Answered decisions per ticket in the window (worklog popups excluded).
    pub decisions: BTreeMap<String, u32>,
    pub event_count: usize,
    /// Always 0: the summary is deterministic and calls no model.
    pub model_requests: u32,
    pub text: String,
}

#[derive(Default)]
struct Activity {
    first_at: u64,
    ms: u64,
    saves: BTreeSet<String>,
    commits: Vec<String>,
}

fn minutes_of(ms: u64) -> u64 {
    (ms + 30_000) / 60_000
}

fn event_keys(e: &Event) -> Vec<String> {
    let mut keys = keys_in(&e.summary);
    if let Some(detail) = &e.detail {
        for k in keys_in(detail) {
            if !keys.contains(&k) {
                keys.push(k);
            }
        }
    }
    keys
}

/// The ticket a branch/commit event sets as "current": `Some(Some(key))` to
/// switch, `Some(None)` for a branch with no key (clears it), `None` when the
/// event does not decide it.
fn sticky_key(e: &Event) -> Option<Option<String>> {
    match e.kind {
        EventKind::GitBranch => Some(event_keys(e).into_iter().next()),
        EventKind::GitCommit => event_keys(e).into_iter().next().map(Some),
        _ => None,
    }
}

fn comment_for(a: &Activity, decisions: u32) -> String {
    let mut parts = Vec::new();
    if !a.saves.is_empty() {
        let names: Vec<&str> = a.saves.iter().take(3).map(String::as_str).collect();
        let more = a.saves.len().saturating_sub(names.len());
        let tail = if more > 0 {
            format!(" and {more} more")
        } else {
            String::new()
        };
        parts.push(format!("Edited {}{tail}", names.join(", ")));
    }
    if !a.commits.is_empty() {
        let shown: Vec<&str> = a.commits.iter().take(3).map(String::as_str).collect();
        parts.push(format!("Commits: {}", shown.join("; ")));
    }
    if decisions > 0 {
        parts.push(format!("{decisions} decision(s) answered"));
    }
    let mut text = if parts.is_empty() {
        "Worked on this ticket (from the editor record).".to_string()
    } else {
        format!("{}.", parts.join(". "))
    };
    if text.chars().count() > COMMENT_MAX {
        text = text.chars().take(COMMENT_MAX).collect();
    }
    text
}

fn file_name(e: &Event) -> String {
    let raw = e.detail.as_deref().unwrap_or(&e.summary);
    raw.rsplit(['/', '\\']).next().unwrap_or(raw).to_string()
}

fn activity<'a>(
    per_key: &'a mut BTreeMap<String, Activity>,
    key: &str,
    at: u64,
) -> &'a mut Activity {
    per_key.entry(key.to_string()).or_insert_with(|| Activity {
        first_at: at,
        ..Activity::default()
    })
}

/// Build the standup for `window` from `events` and `ledger`. `label` is the
/// human date text for the heading (the caller owns the clock and time zone).
pub fn build(events: &[Event], ledger: &[LedgerRow], window: Window, label: &str) -> Standup {
    let mut sorted: Vec<&Event> = events.iter().collect();
    sorted.sort_by_key(|e| e.at);

    // The ticket current when the window opens comes from the last branch or
    // commit before it.
    let mut current: Option<String> = None;
    for e in sorted.iter().filter(|e| e.at < window.since_ms) {
        if let Some(next) = sticky_key(e) {
            current = next;
        }
    }

    let in_window: Vec<Event> = sorted
        .into_iter()
        .filter(|e| e.at >= window.since_ms && e.at < window.until_ms)
        .cloned()
        .collect();
    let seg = segment(&in_window, IDLE_THRESHOLD_SECS);

    let mut per_key: BTreeMap<String, Activity> = BTreeMap::new();
    let mut unattributed_ms = 0u64;
    for episode in &seg.episodes {
        let evs = &episode.events;
        for (i, e) in evs.iter().enumerate() {
            if let Some(next) = sticky_key(e) {
                current = next;
            }
            if let Some(key) = &current {
                let a = activity(&mut per_key, key, e.at);
                match e.kind {
                    EventKind::FileSave => {
                        a.saves.insert(file_name(e));
                    }
                    EventKind::GitCommit => {
                        a.commits
                            .push(e.detail.clone().unwrap_or_else(|| e.summary.clone()));
                    }
                    _ => {}
                }
            }
            if let Some(next) = evs.get(i + 1) {
                let span = next.at.saturating_sub(e.at);
                match &current {
                    Some(key) => activity(&mut per_key, key, e.at).ms += span,
                    None => unattributed_ms += span,
                }
            }
        }
    }

    let mut decisions: BTreeMap<String, u32> = BTreeMap::new();
    for row in ledger {
        if row.at >= window.since_ms && row.at < window.until_ms && !row.id.contains(":worklog:") {
            *decisions.entry(row.ticket_id.clone()).or_insert(0) += 1;
        }
    }

    let entries: Vec<WorklogEntry> = per_key
        .iter()
        .filter(|(_, a)| minutes_of(a.ms) >= 1)
        .map(|(key, a)| WorklogEntry {
            key: key.clone(),
            started_ms: a.first_at,
            minutes: minutes_of(a.ms),
            comment: comment_for(a, decisions.get(key).copied().unwrap_or(0)),
        })
        .collect();
    let unattributed_minutes = minutes_of(unattributed_ms);

    let text = render(
        label,
        &entries,
        &per_key,
        &decisions,
        unattributed_minutes,
        in_window.len(),
    );
    Standup {
        entries,
        unattributed_minutes,
        decisions,
        event_count: in_window.len(),
        model_requests: 0,
        text,
    }
}

fn render(
    label: &str,
    entries: &[WorklogEntry],
    per_key: &BTreeMap<String, Activity>,
    decisions: &BTreeMap<String, u32>,
    unattributed_minutes: u64,
    event_count: usize,
) -> String {
    let mut out = format!("# Standup: {label}\n\n");
    if event_count == 0 && decisions.is_empty() {
        out.push_str("Nothing was recorded in this window. Either the editor was closed, the record was paused, or nothing happened.\n");
        return out;
    }
    out.push_str("## What I worked on\n\n");
    if entries.is_empty() {
        out.push_str(
            "- No time could be attributed to a ticket (no branch or commit named one).\n",
        );
    }
    for e in entries {
        out.push_str(&format!(
            "- **{}**, {}: {}\n",
            e.key,
            e.time_spent(),
            e.comment
        ));
    }
    let shown: BTreeSet<&str> = entries.iter().map(|e| e.key.as_str()).collect();
    for key in per_key.keys().filter(|k| !shown.contains(k.as_str())) {
        out.push_str(&format!("- **{key}**: under a minute\n"));
    }
    if !decisions.is_empty() {
        out.push_str("\n## Decisions answered\n\n");
        for (key, n) in decisions {
            out.push_str(&format!("- {key}: {n}\n"));
        }
    }
    if unattributed_minutes > 0 {
        out.push_str(&format!(
            "\n## Not attributed\n\n- {} of editor time had no ticket key in the branch or commit names, so it is not proposed as a worklog.\n",
            format_duration(unattributed_minutes)
        ));
    }
    out.push_str(
        "\nBuilt from the local record with no model call. Paused and idle time is not counted.\n",
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_record::Source;

    const MIN: u64 = 60_000;

    fn ev(kind: EventKind, source: Source, summary: &str, at_min: u64) -> Event {
        Event::new(source, kind, summary, at_min * MIN)
    }

    fn day() -> Window {
        Window {
            since_ms: 0,
            until_ms: 24 * 60 * MIN,
        }
    }

    #[test]
    fn time_follows_the_branch_and_skips_idle_and_pause() {
        let events = vec![
            ev(EventKind::GitBranch, Source::Git, "jobs/ABC-1-login", 0),
            ev(EventKind::FileSave, Source::File, "a.rs", 10),
            ev(EventKind::FileSave, Source::File, "b.rs", 20),
            // 60 idle minutes: not counted
            ev(EventKind::FileSave, Source::File, "c.rs", 80),
            ev(EventKind::FileSave, Source::File, "c.rs", 95),
            ev(EventKind::Pause, Source::Session, "pause", 96),
            // paused 200 minutes: not counted
            ev(EventKind::Resume, Source::Session, "resume", 300),
            ev(EventKind::GitBranch, Source::Git, "main", 301),
            ev(EventKind::FileSave, Source::File, "d.rs", 310),
        ];
        let s = build(&events, &[], day(), "test");
        assert_eq!(s.entries.len(), 1);
        let e = &s.entries[0];
        assert_eq!(e.key, "ABC-1");
        // 0..20 (20m) + 80..96 (16m) + 300..301 (1m, before the branch switch) = 37m on ABC-1
        assert_eq!(e.minutes, 37);
        assert_eq!(e.started_ms, 0);
        assert_eq!(e.time_spent(), "37m");
        // 301..310 on main has no key
        assert_eq!(s.unattributed_minutes, 9);
        assert_eq!(s.model_requests, 0);
        assert!(s.text.contains("ABC-1") && s.text.contains("Not attributed"));
    }

    #[test]
    fn the_ticket_current_at_window_start_comes_from_earlier_history() {
        let events = vec![
            ev(EventKind::GitBranch, Source::Git, "ABC-7-thing", 0),
            ev(EventKind::FileSave, Source::File, "a.rs", 1000),
            ev(EventKind::FileSave, Source::File, "a.rs", 1010),
        ];
        let w = Window {
            since_ms: 900 * MIN,
            until_ms: 2000 * MIN,
        };
        let s = build(&events, &[], w, "t");
        assert_eq!(s.entries[0].key, "ABC-7");
        assert_eq!(s.entries[0].minutes, 10);
    }

    #[test]
    fn a_commit_naming_a_ticket_switches_to_it() {
        let events = vec![
            ev(EventKind::FileSave, Source::File, "a.rs", 0),
            Event::new(Source::Git, EventKind::GitCommit, "abc123", 5 * MIN)
                .with_detail("DEF-2: fix"),
            ev(EventKind::FileSave, Source::File, "b.rs", 15),
        ];
        let s = build(&events, &[], day(), "t");
        assert_eq!(s.unattributed_minutes, 5);
        assert_eq!(s.entries[0].key, "DEF-2");
        assert_eq!(s.entries[0].minutes, 10);
        assert!(s.entries[0].comment.contains("DEF-2: fix"));
    }

    #[test]
    fn nothing_recorded_says_so_and_proposes_nothing() {
        let s = build(&[], &[], day(), "t");
        assert!(s.entries.is_empty());
        assert!(s.text.contains("Nothing was recorded"));
    }
}
