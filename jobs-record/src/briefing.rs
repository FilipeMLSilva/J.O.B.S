//! Milestone B4 (the design notes): the briefing shown when VS Code opens,
//! built entirely from what `jobs-record` already knows -- zero model
//! calls. `build_briefing` is pure: `Event`s in, a `Briefing` out, no I/O,
//! no `vscode`, no network. `jobs-core/src/briefing_rpc.rs` is the only
//! caller and the only place that touches a store or a clock.
//!
//! Two honesty rules this module holds itself to, both from the B4 brief:
//!
//! - **A number is never fabricated.** Per-project time is the sum of
//!   *observed* episode durations (`crate::segment`'s own episode
//!   start/end) -- a project touched by exactly one event in a window
//!   reports 0ms for it, never a guessed "assume N minutes per edit".
//! - **A gap is labelled by what is actually known about it, never folded
//!   into a vague "idle".** An explicit `Pause`/`Resume` bracket becomes
//!   "not recorded (paused)"; time the caller separately knows the sidecar
//!   itself was not running (`sidecar_down_ms` -- this crate has no way to
//!   observe its own absence, so the shell that restarts it must supply
//!   this) becomes "not recorded". Ordinary unexplained silence
//!   (`segment::GapKind::Idle`) is neither of those things and is not
//!   reported as anything -- it simply is not counted towards any
//!   project, which is the honest reading of "never idle": no invented
//!   label, no invented duration.
//!
//! Project attribution is a heuristic, stated once here because every
//! other computation in this module leans on it: `Event`s carry no
//! repo/workspace field (`event.rs`'s contract is unchanged by this
//! milestone), so a project name is read off a file event's path
//! (`project_from_path`) -- the last path segment before the filename
//! that is not one of a small set of generic container directories
//! (`src`, `lib`, ...). A commit is attributed to whichever project's
//! file event most recently preceded it -- "the project you were in when
//! you committed" -- since `git_commit` events carry only a hash, never a
//! path. Both are best-effort and documented as such rather than silently
//! assumed correct; a future milestone that adds a real workspace-folder
//! field to `Event` should prefer that over this heuristic.

use std::collections::HashMap;

use crate::event::{Event, EventKind, Source};
use crate::segment::{segment, GapKind};

/// Directory names that never name a project on their own -- walked past
/// when reading a project name off a file path.
const GENERIC_DIRS: &[&str] = &[
    "src", "lib", "app", "apps", "test", "tests", "pkg", "cmd", "internal", "dist", "build", "out",
    "bin", "source", "sources", "packages",
];

/// Best-effort project name from a file path: the last directory segment
/// before the filename that is not a generic container directory (walking
/// upward past as many of those as necessary). `None` if the path has no
/// directory segment left to read (e.g. a bare filename, or nothing but
/// generic directories all the way up).
pub fn project_from_path(path: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    let mut segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    segments.pop(); // drop the filename itself
    while let Some(last) = segments.pop() {
        if !GENERIC_DIRS.contains(&last.to_lowercase().as_str()) {
            return Some(last.to_string());
        }
    }
    None
}

/// Where you left off: the most recent file event on record, with its
/// best-effort project and the branch that was checked out at the time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeftOff {
    pub project: Option<String>,
    pub file: String,
    /// The most recent `git_branch` event at or before `at`, if any was
    /// ever recorded. `None` means no branch signal has been seen yet --
    /// an honest absence, not "on main".
    pub branch: Option<String>,
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectTime {
    pub project: String,
    pub ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotRecordedReason {
    /// An explicit `Pause`/`Resume` bracket in the record.
    Paused,
    /// Time the caller knows the sidecar was not running to record
    /// anything at all (this crate cannot observe its own absence).
    SidecarDown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotRecordedGap {
    pub reason: NotRecordedReason,
    pub ms: u64,
}

/// A project with file activity more recent than any commit attributed to
/// it (or with no attributed commit at all) -- recent uncommitted work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenThread {
    pub project: String,
    pub last_at: u64,
    pub idle_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Briefing {
    pub since_ms: u64,
    pub now_ms: u64,
    /// `None` only when no file event has ever been recorded -- the
    /// "empty record" case, said honestly rather than papered over.
    pub left_off: Option<LeftOff>,
    /// Sorted by `ms` descending, then by project name ascending for a
    /// deterministic order when two projects tie.
    pub project_time: Vec<ProjectTime>,
    /// At most one entry per `NotRecordedReason`; a reason with 0ms in the
    /// window is omitted rather than shown as a zero row.
    pub not_recorded: Vec<NotRecordedGap>,
    /// Sorted by `last_at` descending (most recently touched first), then
    /// by project name ascending.
    pub open_threads: Vec<OpenThread>,
    /// "N waiting on you" -- the current size of jobs-decision's pending
    /// store, supplied by the caller (this crate has no dependency on
    /// jobs-decision; see briefing_rpc.rs).
    pub pending_count: u64,
    /// Total events this briefing was built from (all of history, not
    /// just the window) -- lets a caller tell "genuinely nothing recorded
    /// yet" apart from "nothing happened in this window".
    pub event_count: usize,
}

fn is_file_event(e: &Event) -> bool {
    matches!(e.source, Source::File) && matches!(e.kind, EventKind::FileOpen | EventKind::FileSave)
}

fn is_commit_event(e: &Event) -> bool {
    matches!(e.source, Source::Git) && matches!(e.kind, EventKind::GitCommit)
}

fn is_branch_event(e: &Event) -> bool {
    matches!(e.source, Source::Git) && matches!(e.kind, EventKind::GitBranch)
}

/// `events` should already be the full, unfiltered history -- "where you
/// left off" deliberately looks past the briefing's own window (`since_ms`)
/// so a return after a long break still reports the true last state.
fn find_left_off(events: &[Event]) -> Option<LeftOff> {
    let last_file = events
        .iter()
        .filter(|e| is_file_event(e))
        .max_by_key(|e| e.at)?;
    let branch = events
        .iter()
        .filter(|e| is_branch_event(e) && e.at <= last_file.at)
        .max_by_key(|e| e.at)
        .map(|e| e.summary.clone());
    Some(LeftOff {
        project: project_from_path(&last_file.summary),
        file: last_file.summary.clone(),
        branch,
        at: last_file.at,
    })
}

/// The dominant project for one episode's events: whichever project has
/// the most file events in it, tie-broken alphabetically (first wins) for
/// a deterministic result regardless of hash-map iteration order. `None`
/// if the episode has no attributable file events at all (pure git/
/// terminal activity, or paths with no readable project name).
fn dominant_project(events: &[Event]) -> Option<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for e in events {
        if is_file_event(e) {
            if let Some(project) = project_from_path(&e.summary) {
                *counts.entry(project).or_insert(0) += 1;
            }
        }
    }
    counts
        .into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
        .map(|(project, _)| project)
}

fn build_project_time(window_events: &[Event], idle_threshold_secs: u64) -> Vec<ProjectTime> {
    let seg = segment(window_events, idle_threshold_secs);
    let mut totals: HashMap<String, u64> = HashMap::new();
    for episode in &seg.episodes {
        let Some(project) = dominant_project(&episode.events) else {
            continue;
        };
        let start = episode.start().unwrap_or(0);
        let end = episode.end().unwrap_or(start);
        *totals.entry(project).or_insert(0) += end.saturating_sub(start);
    }
    let mut result: Vec<ProjectTime> = totals
        .into_iter()
        .map(|(project, ms)| ProjectTime { project, ms })
        .collect();
    result.sort_by(|a, b| b.ms.cmp(&a.ms).then_with(|| a.project.cmp(&b.project)));
    result
}

fn build_not_recorded(
    window_events: &[Event],
    idle_threshold_secs: u64,
    sidecar_down_ms: u64,
) -> Vec<NotRecordedGap> {
    let seg = segment(window_events, idle_threshold_secs);
    let paused_ms: u64 = seg
        .gaps
        .iter()
        .filter(|g| g.kind == GapKind::Paused)
        .map(|g| g.end.saturating_sub(g.start))
        .sum();

    let mut result = Vec::new();
    if paused_ms > 0 {
        result.push(NotRecordedGap {
            reason: NotRecordedReason::Paused,
            ms: paused_ms,
        });
    }
    if sidecar_down_ms > 0 {
        result.push(NotRecordedGap {
            reason: NotRecordedReason::SidecarDown,
            ms: sidecar_down_ms,
        });
    }
    result
}

fn build_open_threads(window_events: &[Event], now_ms: u64) -> Vec<OpenThread> {
    let mut sorted: Vec<&Event> = window_events.iter().collect();
    sorted.sort_by_key(|e| e.at);

    // A commit is attributed to whichever project's file event most
    // recently preceded it -- "the project you were in when you
    // committed" -- the only attribution possible, since git_commit
    // events carry only a hash, never a path.
    let mut last_commit_at: HashMap<String, u64> = HashMap::new();
    let mut last_project_seen: Option<String> = None;
    for e in &sorted {
        if is_file_event(e) {
            if let Some(project) = project_from_path(&e.summary) {
                last_project_seen = Some(project);
            }
        } else if is_commit_event(e) {
            if let Some(project) = &last_project_seen {
                last_commit_at
                    .entry(project.clone())
                    .and_modify(|at| *at = (*at).max(e.at))
                    .or_insert(e.at);
            }
        }
    }

    let mut last_file_at: HashMap<String, u64> = HashMap::new();
    for e in &sorted {
        if is_file_event(e) {
            if let Some(project) = project_from_path(&e.summary) {
                last_file_at
                    .entry(project)
                    .and_modify(|at| *at = (*at).max(e.at))
                    .or_insert(e.at);
            }
        }
    }

    let mut threads: Vec<OpenThread> = last_file_at
        .into_iter()
        .filter(|(project, last_at)| {
            last_commit_at
                .get(project)
                .map(|committed_at| committed_at < last_at)
                .unwrap_or(true)
        })
        .map(|(project, last_at)| OpenThread {
            project,
            last_at,
            idle_ms: now_ms.saturating_sub(last_at),
        })
        .collect();
    threads.sort_by(|a, b| {
        b.last_at
            .cmp(&a.last_at)
            .then_with(|| a.project.cmp(&b.project))
    });
    threads
}

/// Build the briefing. `events` is the full retained record (used
/// unfiltered for `left_off`); everything windowed (`project_time`,
/// `not_recorded`, `open_threads`) only looks at events with
/// `since_ms <= at <= now_ms`. `sidecar_down_ms` and `pending_count` are
/// supplied by the caller -- neither is observable from `events` alone
/// (see the module doc).
pub fn build_briefing(
    events: &[Event],
    since_ms: u64,
    now_ms: u64,
    sidecar_down_ms: u64,
    pending_count: u64,
    idle_threshold_secs: u64,
) -> Briefing {
    let window_events: Vec<Event> = events
        .iter()
        .filter(|e| e.at >= since_ms && e.at <= now_ms)
        .cloned()
        .collect();

    Briefing {
        since_ms,
        now_ms,
        left_off: find_left_off(events),
        project_time: build_project_time(&window_events, idle_threshold_secs),
        not_recorded: build_not_recorded(&window_events, idle_threshold_secs, sidecar_down_ms),
        open_threads: build_open_threads(&window_events, now_ms),
        pending_count,
        event_count: events.len(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::{EventKind, Source};

    #[test]
    fn project_from_path_walks_past_generic_directories() {
        assert_eq!(
            project_from_path("/repo/orders-api/src/export.ts"),
            Some("orders-api".to_string())
        );
        assert_eq!(
            project_from_path("/repo/web-portal/index.ts"),
            Some("web-portal".to_string())
        );
        assert_eq!(
            project_from_path("/repo/docs/README.md"),
            Some("docs".to_string())
        );
    }

    #[test]
    fn project_from_path_handles_windows_separators_and_drive_letters() {
        assert_eq!(
            project_from_path(r"C:\repo\orders-api\src\export.ts"),
            Some("orders-api".to_string())
        );
    }

    #[test]
    fn project_from_path_is_none_for_a_bare_filename() {
        assert_eq!(project_from_path("README.md"), None);
    }

    #[test]
    fn project_from_path_is_none_when_every_segment_is_generic() {
        assert_eq!(project_from_path("/src/lib/export.ts"), None);
    }

    #[test]
    fn dominant_project_tie_breaks_alphabetically() {
        let events = vec![
            Event::new(Source::File, EventKind::FileSave, "/repo/beta/a.ts", 1),
            Event::new(Source::File, EventKind::FileSave, "/repo/alpha/a.ts", 2),
        ];
        assert_eq!(dominant_project(&events), Some("alpha".to_string()));
    }

    #[test]
    fn empty_record_is_said_honestly() {
        let briefing = build_briefing(&[], 0, 1_000, 0, 0, 900);
        assert_eq!(briefing.event_count, 0);
        assert_eq!(briefing.left_off, None);
        assert!(briefing.project_time.is_empty());
        assert!(briefing.not_recorded.is_empty());
        assert!(briefing.open_threads.is_empty());
        assert_eq!(briefing.pending_count, 0);
    }
}
