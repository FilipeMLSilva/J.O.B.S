//! E6 / M2: turn the usage record into proposed preference rules, with no
//! model and no guessed constants.
//!
//! A *cell* is one pattern: (mode, kind, tool) or (repo, kind, tool), counted
//! over the events. A cell becomes a proposal only when repetition in it is
//! unlikely to be chance, judged against the person's own data:
//!
//! - **Baseline.** Cells exist only because they were seen at least once, so
//!   the baseline rate of a cell is the mean count of the *other* cells of the
//!   same family, and never below 1 (the smallest count a cell can have).
//!   Counts are modelled as Poisson around that baseline.
//! - **Threshold.** `alpha = 1 / (M + 1)` where M is the number of cells
//!   tested, so the expected number of chance proposals per analysis is
//!   `M / (M + 1) < 1`. More distinct patterns in the record means a stricter
//!   bar; a sparse record means a lower one. A cell needs `P(X >= count) <
//!   alpha`.
//! - **Recurrence.** "Repeated" means on at least 2 different days; that is the
//!   definition of repeating, not a tuning knob. One busy afternoon is not a habit.
//! - **Not corrected.** Uses that went fine must outnumber uses that were
//!   refused, failed, or corrected (undo, "Other", rejected draft). A tool the
//!   person keeps pushing back on is not a preference.
//!
//! Below that bar the answer is "not enough data yet", with the numbers.
//! Rules the person already approved or removed are never proposed again.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use jobs_context::cap::fnv_hex;
use jobs_record::UsageEvent;
use serde::{Deserialize, Serialize};

const DAY_MS: u64 = 86_400_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Mode,
    Repo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Proposal {
    pub id: String,
    pub scope: Scope,
    pub mode: String,
    /// Salted repo hash, for `Scope::Repo`.
    pub repo: Option<String>,
    pub kind: String,
    pub tool: String,
    pub text: String,
    pub count: usize,
    pub days: usize,
    pub positive: usize,
    pub negative: usize,
    pub p_value: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    NotEnoughData,
    Ready,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Analysis {
    pub status: Status,
    /// A plain sentence: why there is not enough data, or what was found.
    pub message: String,
    pub events_seen: usize,
    pub cells_tested: usize,
    pub alpha: f64,
    /// Repeats a pattern would need, on this record, to count (always on 2+ days).
    pub repeats_needed: usize,
    pub proposals: Vec<Proposal>,
}

/// `P(X >= c)` for X ~ Poisson(lambda).
pub fn poisson_tail(c: usize, lambda: f64) -> f64 {
    let mut term = (-lambda).exp();
    let mut below = 0.0;
    for i in 0..c {
        below += term;
        term *= lambda / (i as f64 + 1.0);
    }
    (1.0 - below).max(0.0)
}

fn phrase(kind: &str) -> &'static str {
    match kind {
        "pr_review" => "PR reviews",
        "story_check" => "story checks",
        "ticket_plan" => "ticket plans",
        "secret_scan" => "secret scans of a diff",
        "docs_search" => "searching the project docs",
        "inbox" => "the PR and ticket inbox",
        "archive_search" => "searching archived work",
        _ => "this kind of request",
    }
}

fn rule_text(scope: Scope, mode: &str, kind: &str, tool: &str) -> String {
    let lead = match (scope, mode) {
        (Scope::Repo, _) => "In this repo, for".to_string(),
        (_, "dev") => "In Dev mode, for".to_string(),
        (_, "po") => "In PO mode, for".to_string(),
        _ => "For".to_string(),
    };
    format!(
        "{lead} {}, use the J.O.B.S `{tool}` tool without waiting to be told.",
        phrase(kind)
    )
}

pub fn rule_id(scope: Scope, mode: &str, repo: Option<&str>, kind: &str, tool: &str) -> String {
    let s = match scope {
        Scope::Mode => "mode",
        Scope::Repo => "repo",
    };
    let mode = if scope == Scope::Mode { mode } else { "" };
    fnv_hex(&format!(
        "{s}|{mode}|{}|{kind}|{tool}",
        repo.unwrap_or_default()
    ))
}

#[derive(Default)]
struct Cell {
    count: usize,
    days: BTreeSet<u64>,
    positive: usize,
    negative: usize,
    repos: BTreeSet<Option<String>>,
}

fn family_baseline(
    cells: &BTreeMap<(String, String, String), Cell>,
    skip: &(String, String, String),
) -> f64 {
    let (sum, n) = cells
        .iter()
        .filter(|(k, _)| *k != skip)
        .fold((0usize, 0usize), |(s, n), (_, c)| (s + c.count, n + 1));
    if n == 0 {
        1.0
    } else {
        (sum as f64 / n as f64).max(1.0)
    }
}

/// Analyse `events`. `known` holds the ids of rules the person has already
/// approved or removed; they are never proposed again.
pub fn analyze(events: &[UsageEvent], known: &HashSet<String>) -> Analysis {
    let eligible: Vec<&UsageEvent> = events
        .iter()
        .filter(|e| e.tool.starts_with("jobs_") && e.kind != "command" && e.kind != "other")
        .collect();

    let mut mode_cells: BTreeMap<(String, String, String), Cell> = BTreeMap::new();
    let mut repo_cells: BTreeMap<(String, String, String), Cell> = BTreeMap::new();
    for e in &eligible {
        let add = |cells: &mut BTreeMap<(String, String, String), Cell>, first: &str| {
            let c = cells
                .entry((first.to_string(), e.kind.clone(), e.tool.clone()))
                .or_default();
            c.count += 1;
            c.days.insert(e.at / DAY_MS);
            if e.is_positive() {
                c.positive += 1;
            } else {
                c.negative += 1;
            }
            c.repos.insert(e.repo.clone());
        };
        add(&mut mode_cells, &e.mode);
        if let Some(r) = &e.repo {
            add(&mut repo_cells, r);
        }
    }

    let cells_tested = mode_cells.len() + repo_cells.len();
    let alpha = 1.0 / (cells_tested as f64 + 1.0);
    let all_counts: usize = mode_cells
        .values()
        .chain(repo_cells.values())
        .map(|c| c.count)
        .sum();
    let global_lambda = if cells_tested == 0 {
        1.0
    } else {
        (all_counts as f64 / cells_tested as f64).max(1.0)
    };
    let repeats_needed = (2..100_000)
        .find(|&k| poisson_tail(k, global_lambda) < alpha)
        .unwrap_or(100_000);

    let mut found: Vec<Proposal> = Vec::new();
    let mut strongest: Option<(usize, usize)> = None;
    for (scope, cells) in [(Scope::Mode, &mode_cells), (Scope::Repo, &repo_cells)] {
        for (key, cell) in cells {
            let lambda = family_baseline(cells, key);
            let p = poisson_tail(cell.count, lambda);
            if strongest.is_none_or(|(c, _)| cell.count > c) {
                strongest = Some((cell.count, cell.days.len()));
            }
            // A mode-wide rule must show up in more than one repo context;
            // a pattern that lives in a single repo is that repo's rule.
            if scope == Scope::Mode && cell.repos.len() < 2 {
                continue;
            }
            if p < alpha && cell.days.len() >= 2 && cell.positive > cell.negative {
                let (mode, repo) = match scope {
                    Scope::Mode => (key.0.clone(), None),
                    Scope::Repo => ("any".to_string(), Some(key.0.clone())),
                };
                found.push(Proposal {
                    id: rule_id(scope, &mode, repo.as_deref(), &key.1, &key.2),
                    scope,
                    text: rule_text(scope, &mode, &key.1, &key.2),
                    mode,
                    repo,
                    kind: key.1.clone(),
                    tool: key.2.clone(),
                    count: cell.count,
                    days: cell.days.len(),
                    positive: cell.positive,
                    negative: cell.negative,
                    p_value: p,
                });
            }
        }
    }
    // A mode-wide proposal covers the same kind and tool in any single repo.
    let mode_covered: HashSet<(String, String)> = found
        .iter()
        .filter(|p| p.scope == Scope::Mode)
        .map(|p| (p.kind.clone(), p.tool.clone()))
        .collect();
    found.retain(|p| {
        p.scope == Scope::Mode || !mode_covered.contains(&(p.kind.clone(), p.tool.clone()))
    });

    let had_any = !found.is_empty();
    found.retain(|p| !known.contains(&p.id));
    found.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));

    let (status, message) = if !had_any {
        let msg = match strongest {
            None => "Not enough data yet: no J.O.B.S tool use has been recorded.".to_string(),
            Some((c, d)) => format!(
                "Not enough data yet: the most repeated pattern has {c} use(s) on {d} day(s); on this record a pattern needs about {repeats_needed} repeats on at least 2 different days, mostly without corrections."
            ),
        };
        (Status::NotEnoughData, msg)
    } else if found.is_empty() {
        (
            Status::Ready,
            "Nothing new to propose: every pattern found is already a rule or was removed."
                .to_string(),
        )
    } else {
        (
            Status::Ready,
            format!(
                "{} proposed rule(s) from {} recorded use(s).",
                found.len(),
                eligible.len()
            ),
        )
    };

    Analysis {
        status,
        message,
        events_seen: eligible.len(),
        cells_tested,
        alpha,
        repeats_needed,
        proposals: found,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_matches_known_values() {
        assert!((poisson_tail(0, 2.0) - 1.0).abs() < 1e-12);
        // P(X>=1 | 1) = 1 - e^-1
        assert!((poisson_tail(1, 1.0) - (1.0 - (-1.0f64).exp())).abs() < 1e-12);
    }
}
