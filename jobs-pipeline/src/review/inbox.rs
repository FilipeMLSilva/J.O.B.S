//! C1 inbox grouping: pull requests grouped by the `[TICKET-XXXX]` prefix of
//! their title. Two rules carry the milestone's check ("fixture PR set grouped
//! 100%, no-suffix PRs kept"):
//! - **Nothing is dropped.** A PR whose title has no valid leading key goes to
//!   the `unlinked` group, never away, so `prs_grouped == prs_in` always.
//! - **`TASK-0000` is flagged.** Ad-hoc work under the placeholder key is
//!   unfinished by definition (C11); its group carries the reason, sorts
//!   first, and the ad-hoc ledger's unfinished runs are merged in so a run
//!   whose PR was not in the fetched list still shows.

use std::collections::{BTreeMap, HashSet};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::dev::adhoc::{is_placeholder_key, is_valid_key, merge_blocker, PLACEHOLDER_KEY};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrItem {
    pub number: u64,
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    /// `github` for a fetched PR, `ledger` for an unfinished ad-hoc run that
    /// was not in the fetched list.
    #[serde(default = "github")]
    pub source: String,
}

fn github() -> String {
    "github".to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TicketKind {
    Assigned,
    New,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketItem {
    pub key: String,
    pub summary: String,
    #[serde(default)]
    pub status: Option<String>,
    pub kind: TicketKind,
}

/// One ticket's group, or the `unlinked` group when `key` is `None`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Group {
    pub key: Option<String>,
    pub prs: Vec<PrItem>,
    pub tickets: Vec<TicketItem>,
    pub unfinished: bool,
    /// Why the group is flagged (set exactly when `unfinished`).
    pub flag: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Counts {
    pub prs_in: usize,
    pub prs_grouped: usize,
    pub prs_keyed: usize,
    pub prs_unlinked: usize,
    pub tickets: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Inbox {
    pub groups: Vec<Group>,
    pub counts: Counts,
}

/// Parse fetched PRs from JSON (the wire shape the extension sends).
pub fn prs_from_json(values: &[serde_json::Value]) -> Result<Vec<PrItem>, String> {
    values
        .iter()
        .map(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))
        .collect()
}

/// Parse fetched tickets from JSON.
pub fn tickets_from_json(values: &[serde_json::Value]) -> Result<Vec<TicketItem>, String> {
    values
        .iter()
        .map(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))
        .collect()
}

fn prefix_re() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*\[([^\]\s]+)\]").expect("static regex"))
}

/// The ticket key a PR title starts with (`[ABC-123] Add limiter`), if any.
/// Strict: the key must be a valid upper-case key, and must be the prefix.
pub fn title_key(title: &str) -> Option<String> {
    let key = prefix_re().captures(title)?.get(1)?.as_str();
    is_valid_key(key).then(|| key.to_string())
}

fn key_order(key: &str) -> (u8, String, u64) {
    let (project, number) = key.rsplit_once('-').unwrap_or((key, "0"));
    (
        u8::from(!is_placeholder_key(key)),
        project.to_string(),
        number.parse().unwrap_or(0),
    )
}

/// Group `prs` and `tickets`; `ledger_unfinished` are the ad-hoc ledger's
/// unfinished `TASK-0000` runs (`adhoc/unfinished`), merged into that group.
pub fn group(prs: Vec<PrItem>, tickets: Vec<TicketItem>, ledger_unfinished: Vec<PrItem>) -> Inbox {
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut keyed: BTreeMap<String, Group> = BTreeMap::new();
    let mut unlinked: Vec<PrItem> = Vec::new();
    let mut prs_in = 0usize;

    let new_group = |key: &str| Group {
        key: Some(key.to_string()),
        prs: Vec::new(),
        tickets: Vec::new(),
        unfinished: is_placeholder_key(key),
        flag: merge_blocker(key),
    };

    let ledger = ledger_unfinished.into_iter().map(|mut pr| {
        pr.source = "ledger".to_string();
        (PLACEHOLDER_KEY.to_string(), pr)
    });
    let fetched = prs.into_iter().map(|pr| (String::new(), pr));

    // Fetched PRs first so a PR present in both lists keeps its GitHub shape.
    for (forced, pr) in fetched.chain(ledger) {
        let identity = if pr.url.is_empty() {
            (
                format!("{}|{}", pr.repo, pr.branch.clone().unwrap_or_default()),
                pr.number.to_string(),
            )
        } else {
            (String::new(), pr.url.clone())
        };
        if !seen.insert(identity) {
            continue;
        }
        prs_in += 1;
        let key = if forced.is_empty() {
            title_key(&pr.title)
        } else {
            Some(forced)
        };
        match key {
            Some(key) => keyed
                .entry(key.clone())
                .or_insert_with(|| new_group(&key))
                .prs
                .push(pr),
            None => unlinked.push(pr),
        }
    }

    let mut ticket_count = 0usize;
    let mut placed: HashSet<String> = HashSet::new();
    let mut ordered = tickets;
    // `assigned` wins over `new` when a ticket appears as both.
    ordered.sort_by_key(|t| u8::from(t.kind == TicketKind::New));
    for ticket in ordered {
        if !placed.insert(ticket.key.clone()) {
            continue;
        }
        ticket_count += 1;
        keyed
            .entry(ticket.key.clone())
            .or_insert_with(|| new_group(&ticket.key))
            .tickets
            .push(ticket);
    }

    let prs_keyed: usize = keyed.values().map(|g| g.prs.len()).sum();
    let prs_unlinked = unlinked.len();
    let mut groups: Vec<Group> = keyed.into_values().collect();
    groups.sort_by_key(|g| key_order(g.key.as_deref().unwrap_or("")));
    if !unlinked.is_empty() {
        groups.push(Group {
            key: None,
            prs: unlinked,
            tickets: Vec::new(),
            unfinished: false,
            flag: None,
        });
    }
    Inbox {
        groups,
        counts: Counts {
            prs_in,
            prs_grouped: prs_keyed + prs_unlinked,
            prs_keyed,
            prs_unlinked,
            tickets: ticket_count,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(number: u64, title: &str) -> PrItem {
        PrItem {
            number,
            title: title.to_string(),
            url: format!("https://example.invalid/o/r/pull/{number}"),
            repo: "o/r".to_string(),
            branch: None,
            author: None,
            source: "github".to_string(),
        }
    }

    /// The fixture PR set: every shape a title can take.
    fn fixture() -> Vec<PrItem> {
        vec![
            pr(1, "[ABC-101] Add rate limiter"),
            pr(2, "[ABC-101] Rate limiter: docs"),
            pr(3, "[ABC-7] Fix typo"),
            pr(4, "[XYZ-9000] Migrate config"),
            pr(5, "[TASK-0000] Quick spike on cache"),
            pr(6, "Bump dependencies"),
            pr(7, "ABC-101 missing brackets"),
            pr(8, "[abc-101] lower case is not a key"),
            pr(9, "Fixes [ABC-101] but key is not the prefix"),
            pr(10, "[ABC-] empty number"),
            pr(11, "   [ABC-12]   leading spaces"),
            pr(12, ""),
            pr(13, "[ABC_X-5] underscore project"),
        ]
    }

    #[test]
    fn title_key_is_strict_about_shape_and_position() {
        assert_eq!(title_key("[ABC-101] x"), Some("ABC-101".into()));
        assert_eq!(title_key("  [ABC-12] x"), Some("ABC-12".into()));
        assert_eq!(title_key("[abc-1] x"), None);
        assert_eq!(title_key("x [ABC-1]"), None);
        assert_eq!(title_key("[ABC-] x"), None);
        assert_eq!(title_key("[ABC-1x] x"), None);
        assert_eq!(title_key(""), None);
    }

    #[test]
    fn the_fixture_pr_set_is_grouped_100_percent_and_no_suffix_prs_are_kept() {
        let inbox = group(fixture(), vec![], vec![]);
        let c = &inbox.counts;
        println!(
            "inbox fixture: {}/{} PRs grouped ({} keyed, {} unlinked)",
            c.prs_grouped, c.prs_in, c.prs_keyed, c.prs_unlinked
        );
        assert_eq!(c.prs_in, 13);
        assert_eq!(
            c.prs_grouped, c.prs_in,
            "every PR lands in exactly one group"
        );
        let listed: usize = inbox.groups.iter().map(|g| g.prs.len()).sum();
        assert_eq!(listed, 13);
        // keyed: 1,2,3,4,5,11,13
        assert_eq!(c.prs_keyed, 7);
        let unlinked = inbox.groups.last().unwrap();
        assert_eq!(unlinked.key, None);
        let numbers: Vec<u64> = unlinked.prs.iter().map(|p| p.number).collect();
        assert_eq!(numbers, vec![6, 7, 8, 9, 10, 12]);
    }

    #[test]
    fn task_0000_is_flagged_unfinished_and_sorts_first() {
        let inbox = group(fixture(), vec![], vec![]);
        let first = &inbox.groups[0];
        assert_eq!(first.key.as_deref(), Some("TASK-0000"));
        assert!(first.unfinished);
        assert!(first.flag.as_deref().unwrap().contains("TASK-0000"));
        assert!(inbox.groups.iter().skip(1).all(|g| !g.unfinished));
    }

    #[test]
    fn ledger_unfinished_runs_are_merged_and_deduped_by_url() {
        let in_list = pr(5, "[TASK-0000] Quick spike on cache");
        let ledger_only = PrItem {
            number: 0,
            title: "ledger".into(),
            url: "https://example.invalid/o/r/pull/77".into(),
            repo: "o/r".into(),
            branch: Some("jobs/task-0000-x".into()),
            author: None,
            source: "github".into(),
        };
        let inbox = group(vec![in_list.clone()], vec![], vec![in_list, ledger_only]);
        assert_eq!(inbox.counts.prs_in, 2);
        let g = &inbox.groups[0];
        assert_eq!(g.prs.len(), 2);
        assert_eq!(g.prs[1].source, "ledger");
    }

    #[test]
    fn a_duplicate_pr_is_counted_once() {
        let inbox = group(vec![pr(1, "[A-1] x"), pr(1, "[A-1] x")], vec![], vec![]);
        assert_eq!(inbox.counts.prs_in, 1);
        assert_eq!(inbox.counts.prs_grouped, 1);
    }

    #[test]
    fn tickets_join_their_group_assigned_beats_new_and_empty_groups_show() {
        let tickets = vec![
            TicketItem {
                key: "ABC-101".into(),
                summary: "Rate limiter".into(),
                status: None,
                kind: TicketKind::New,
            },
            TicketItem {
                key: "ABC-101".into(),
                summary: "Rate limiter".into(),
                status: None,
                kind: TicketKind::Assigned,
            },
            TicketItem {
                key: "QQQ-5".into(),
                summary: "No PR yet".into(),
                status: Some("To Do".into()),
                kind: TicketKind::New,
            },
        ];
        let inbox = group(fixture(), tickets, vec![]);
        assert_eq!(inbox.counts.tickets, 2);
        let abc = inbox
            .groups
            .iter()
            .find(|g| g.key.as_deref() == Some("ABC-101"))
            .unwrap();
        assert_eq!(abc.tickets.len(), 1);
        assert_eq!(abc.tickets[0].kind, TicketKind::Assigned);
        assert_eq!(abc.prs.len(), 2);
        let qqq = inbox
            .groups
            .iter()
            .find(|g| g.key.as_deref() == Some("QQQ-5"))
            .unwrap();
        assert!(qqq.prs.is_empty());
        // numeric, not lexical, order within a project
        let abc_keys: Vec<&str> = inbox
            .groups
            .iter()
            .filter_map(|g| g.key.as_deref())
            .filter(|k| k.starts_with("ABC-"))
            .collect();
        assert_eq!(abc_keys, vec!["ABC-7", "ABC-12", "ABC-101"]);
    }
}
