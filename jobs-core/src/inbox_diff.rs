//! `inbox/diff`: the deterministic "what changed since you last looked" for the
//! live inbox feed. The extension polls `gh` and the Jira board (free, no model)
//! and hands this module two snapshots; the answer is typed events plus a plain
//! sentence for each. Nothing here touches the network or a model: the same two
//! snapshots always give the same events, in the same order.
//!
//! `inbox/diff { old?, new, me?, compares? }`
//! - `old`/`new`: `{ prs?: { "<key>": PrSnap }, tickets?: { "<key>": TicketSnap } }`.
//!   A side that is absent is not compared: a missing `old.prs` is a baseline (the
//!   first look, so no events) and a missing `new.prs` means that source failed this
//!   time (a failed source is never read as an empty one).
//! - `me`: `{ github?, jira? }`, so the user's own comments and reviews are not news.
//! - `compares`: `{ "<pr key>": <raw gh compare payload> }`. The head SHA moving needs
//!   the changed files and a diffstat, which only the shell can fetch. So the first
//!   call (no `compares`) names what it needs in `compareNeeded`, the shell fetches
//!   each, and the second call returns the finished `new_commits` events.
//!
//! Answer: `{ events, compareNeeded, baseline: { prs, tickets } }`.
//! Event types: `new_commits`, `new_comment`, `review_requested`, `changes_requested`,
//! `approved`, `ci_failed`, `ci_passed`, `merged`, `closed`, `mentioned`, `assigned`,
//! `status_changed`, `ticket_added`, `comment_addressed`.
//!
//! `comment_addressed` (Stage H): a comment *I* made on a PR looks addressed, because someone replied to it in the
//! thread (`replyTo` names my comment) or because the head moved with a commit touching the file my comment was on
//! (`path`). It is a deterministic hint, not a verdict: whether the comment is really addressed is the Re-check's job.

use std::collections::{BTreeMap, BTreeSet};

use jobs_bridge::{error_codes, RpcErrorObject};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[cfg(test)]
const EVENT_TYPES: [&str; 14] = [
    "new_commits",
    "new_comment",
    "review_requested",
    "changes_requested",
    "approved",
    "ci_failed",
    "ci_passed",
    "merged",
    "closed",
    "mentioned",
    "assigned",
    "status_changed",
    "ticket_added",
    "comment_addressed",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CommentSnap {
    pub id: u64,
    pub user: String,
    pub mentions_me: bool,
    /// The file an inline review comment is on. Issue comments have none.
    pub path: Option<String>,
    /// The comment this one replies to (same id space as `id`).
    pub reply_to: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ReviewSnap {
    pub id: u64,
    pub user: String,
    /// `approved`, `changes_requested`, `commented`, `dismissed`.
    pub state: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckSnap {
    pub name: String,
    /// `None` while the check is still running.
    pub conclusion: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PrSnap {
    pub key: String,
    pub repo: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author: String,
    /// `open`, `closed` or `merged`.
    pub state: String,
    pub head_sha: String,
    /// Authored by me.
    pub mine: bool,
    pub review_requested: bool,
    pub assigned: bool,
    /// The `updated_at` of a notification whose reason was a mention. A change is a new mention.
    pub mention_at: Option<String>,
    pub comments: Vec<CommentSnap>,
    pub reviews: Vec<ReviewSnap>,
    pub checks: Vec<CheckSnap>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TicketSnap {
    pub key: String,
    pub summary: String,
    pub status: String,
    pub assignee: Option<String>,
    pub url: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Side {
    prs: Option<BTreeMap<String, PrSnap>>,
    tickets: Option<BTreeMap<String, TicketSnap>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Me {
    github: Option<String>,
    jira: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct FileChange {
    pub filename: String,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct CommitInfo {
    pub sha: String,
    pub message: String,
    pub author: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    /// `pr` or `ticket`.
    pub kind: String,
    /// The snapshot key the event belongs to (`host/owner/repo#12`, or `ABC-1`).
    pub item: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub title: String,
    pub url: String,
    pub actor: Option<String>,
    /// `needs_you`, `good_news` or `info`: which chime, if any.
    pub tone: String,
    pub count: Option<u64>,
    pub from: Option<String>,
    pub to: Option<String>,
    /// For `new_commits`: the commits, the changed files and the diffstat (from `compare`).
    pub commits: Vec<CommitInfo>,
    pub files: Vec<FileChange>,
    pub additions: u64,
    pub deletions: u64,
    /// Whether `compare` was available for a `new_commits` event.
    pub compared: bool,
    pub summary: String,
}

fn event(kind: &str, item: &str, title: &str, url: &str, event_type: &str, tone: &str) -> Event {
    Event {
        kind: kind.to_string(),
        item: item.to_string(),
        event_type: event_type.to_string(),
        title: title.to_string(),
        url: url.to_string(),
        tone: tone.to_string(),
        ..Event::default()
    }
}

fn same(a: &str, b: &Option<String>) -> bool {
    b.as_deref()
        .map(|x| x.eq_ignore_ascii_case(a))
        .unwrap_or(false)
}

fn is_me(user: &str, me: &Me) -> bool {
    !user.is_empty() && same(user, &me.github)
}

fn plural(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(7)]
}

/// `pass`, `fail` or `pending` over a PR's checks. No checks is `pending` (nothing to report).
pub fn check_state(checks: &[CheckSnap]) -> &'static str {
    if checks.is_empty() {
        return "pending";
    }
    let bad = |c: &CheckSnap| {
        matches!(
            c.conclusion.as_deref(),
            Some(
                "failure"
                    | "timed_out"
                    | "cancelled"
                    | "action_required"
                    | "startup_failure"
                    | "error"
            )
        )
    };
    if checks.iter().any(bad) {
        return "fail";
    }
    if checks.iter().all(|c| {
        matches!(
            c.conclusion.as_deref(),
            Some("success" | "neutral" | "skipped")
        )
    }) {
        return "pass";
    }
    "pending"
}

fn failed_names(checks: &[CheckSnap]) -> Vec<String> {
    checks
        .iter()
        .filter(|c| {
            matches!(
                c.conclusion.as_deref(),
                Some(
                    "failure"
                        | "timed_out"
                        | "cancelled"
                        | "action_required"
                        | "startup_failure"
                        | "error"
                )
            )
        })
        .map(|c| c.name.clone())
        .collect()
}

fn u64_of(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Reads a raw `gh api repos/o/r/compare/a...b` payload into commits, files and a diffstat.
pub fn read_compare(raw: &Value) -> (Vec<CommitInfo>, Vec<FileChange>) {
    let commits = raw
        .get("commits")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|c| CommitInfo {
                    sha: str_of(c, "sha").to_string(),
                    message: str_of(c.get("commit").unwrap_or(&Value::Null), "message")
                        .lines()
                        .next()
                        .unwrap_or("")
                        .to_string(),
                    author: {
                        let login = str_of(c.get("author").unwrap_or(&Value::Null), "login");
                        if login.is_empty() {
                            str_of(
                                c.get("commit")
                                    .and_then(|x| x.get("author"))
                                    .unwrap_or(&Value::Null),
                                "name",
                            )
                            .to_string()
                        } else {
                            login.to_string()
                        }
                    },
                })
                .collect()
        })
        .unwrap_or_default();
    let files = raw
        .get("files")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|f| FileChange {
                    filename: str_of(f, "filename").to_string(),
                    status: str_of(f, "status").to_string(),
                    additions: u64_of(f, "additions"),
                    deletions: u64_of(f, "deletions"),
                })
                .collect()
        })
        .unwrap_or_default();
    (commits, files)
}

fn pr_events(
    key: &str,
    old: Option<&PrSnap>,
    new: &PrSnap,
    me: &Me,
    compares: &BTreeMap<String, Value>,
    needed: &mut Vec<Value>,
    out: &mut Vec<Event>,
) {
    let mk = |t: &str, tone: &str| event("pr", key, &new.title, &new.url, t, tone);
    let label = format!("#{}", new.number);
    let (old_comment_ids, old_review_ids): (BTreeSet<u64>, BTreeSet<u64>) = match old {
        Some(o) => (
            o.comments.iter().map(|c| c.id).collect(),
            o.reviews.iter().map(|r| r.id).collect(),
        ),
        // New to the feed: what is already on it is background, not news.
        None => (
            new.comments.iter().map(|c| c.id).collect(),
            new.reviews.iter().map(|r| r.id).collect(),
        ),
    };
    let new_comments: Vec<&CommentSnap> = new
        .comments
        .iter()
        .filter(|c| !old_comment_ids.contains(&c.id) && !is_me(&c.user, me))
        .collect();
    let new_reviews: Vec<&ReviewSnap> = new
        .reviews
        .iter()
        .filter(|r| !old_review_ids.contains(&r.id) && !is_me(&r.user, me))
        .collect();

    // Asked to review / assigned: a flag that turned on (or is on for a PR that is new to the feed).
    if new.review_requested && !old.map(|o| o.review_requested).unwrap_or(false) {
        let mut e = mk("review_requested", "needs_you");
        e.actor = Some(new.author.clone()).filter(|a| !a.is_empty());
        e.summary = format!(
            "{} asked you to review {label} \"{}\".",
            new.author_or("Someone"),
            new.title
        );
        out.push(e);
    }
    if new.assigned && !old.map(|o| o.assigned).unwrap_or(false) {
        let mut e = mk("assigned", "info");
        e.summary = format!("{label} \"{}\" was assigned to you.", new.title);
        out.push(e);
    }

    // Mentions: a new comment that names me, or (with nothing else new) a new mention notification.
    let mentioning: Vec<&&CommentSnap> = new_comments.iter().filter(|c| c.mentions_me).collect();
    let mention_changed =
        new.mention_at.is_some() && new.mention_at != old.and_then(|o| o.mention_at.clone());
    if !mentioning.is_empty()
        || (mention_changed && new_comments.is_empty() && new_reviews.is_empty())
    {
        let mut e = mk("mentioned", "needs_you");
        let who = mentioning.last().map(|c| c.user.clone());
        e.count = Some(mentioning.len().max(1) as u64);
        e.actor = who.clone();
        e.summary = format!(
            "{} mentioned you on {label} \"{}\".",
            who.unwrap_or_else(|| "Someone".to_string()),
            new.title
        );
        out.push(e);
    }

    // Other new comments (not already reported as a mention).
    let plain: Vec<&&CommentSnap> = new_comments.iter().filter(|c| !c.mentions_me).collect();
    if !plain.is_empty() {
        let mut e = mk("new_comment", "info");
        let n = plain.len() as u64;
        let who = plain.last().map(|c| c.user.clone()).unwrap_or_default();
        e.count = Some(n);
        e.actor = Some(who.clone());
        e.summary = format!(
            "{who} left {} on {label} \"{}\".",
            plural(n, "comment", "comments"),
            new.title
        );
        out.push(e);
    }

    // Reviews on my own PR.
    if new.mine {
        for r in &new_reviews {
            match r.state.as_str() {
                "changes_requested" => {
                    let mut e = mk("changes_requested", "needs_you");
                    e.actor = Some(r.user.clone());
                    e.summary =
                        format!("{} requested changes on {label} \"{}\".", r.user, new.title);
                    out.push(e);
                }
                "approved" => {
                    let mut e = mk("approved", "good_news");
                    e.actor = Some(r.user.clone());
                    e.summary = format!("{} approved {label} \"{}\".", r.user, new.title);
                    out.push(e);
                }
                _ => {}
            }
        }
    }

    // New commits: the head SHA moved. Files and the diffstat come from `compare`.
    if let Some(o) = old {
        if !o.head_sha.is_empty() && !new.head_sha.is_empty() && o.head_sha != new.head_sha {
            let mut e = mk("new_commits", "info");
            e.from = Some(o.head_sha.clone());
            e.to = Some(new.head_sha.clone());
            match compares.get(key) {
                Some(raw) => {
                    let (commits, files) = read_compare(raw);
                    e.additions = files.iter().map(|f| f.additions).sum();
                    e.deletions = files.iter().map(|f| f.deletions).sum();
                    let n = if commits.is_empty() {
                        u64_of(raw, "total_commits").max(u64_of(raw, "ahead_by"))
                    } else {
                        commits.len() as u64
                    };
                    e.count = Some(n.max(1));
                    e.actor = commits
                        .last()
                        .map(|c| c.author.clone())
                        .filter(|a| !a.is_empty());
                    e.commits = commits;
                    e.files = files;
                    e.compared = true;
                }
                None => {
                    needed.push(json!({ "item": key, "repo": new.repo, "from": o.head_sha, "to": new.head_sha }));
                }
            }
            let who = e.actor.clone().unwrap_or_else(|| new.author_or("Someone"));
            e.summary = if e.compared {
                let n = e.count.unwrap_or(1);
                format!(
                    "{who} pushed {} to {label} touching {} (+{} \u{2212}{}).",
                    plural(n, "commit", "commits"),
                    plural(e.files.len() as u64, "file", "files"),
                    e.additions,
                    e.deletions
                )
            } else {
                format!(
                    "{who} pushed new commits to {label} ({} to {}).",
                    short(&o.head_sha),
                    short(&new.head_sha)
                )
            };
            out.push(e);
        }
    }

    // Comments I made that look addressed: a reply on the thread, or a commit touching the commented file.
    if let Some(o) = old {
        let mine: Vec<&CommentSnap> = new.comments.iter().filter(|c| is_me(&c.user, me)).collect();
        if !mine.is_empty() {
            let mut addressed: BTreeSet<u64> = BTreeSet::new();
            let mut by_reply = false;
            for c in &new_comments {
                if let Some(r) = c.reply_to {
                    if mine.iter().any(|m| m.id == r) && addressed.insert(r) {
                        by_reply = true;
                    }
                }
            }
            let mut by_commit = false;
            if !o.head_sha.is_empty() && !new.head_sha.is_empty() && o.head_sha != new.head_sha {
                if let Some(raw) = compares.get(key) {
                    let (_, files) = read_compare(raw);
                    for m in &mine {
                        let existed = o.comments.iter().any(|c| c.id == m.id);
                        let touched = m
                            .path
                            .as_deref()
                            .map(|p| files.iter().any(|f| f.filename == p))
                            .unwrap_or(false);
                        if existed && touched && addressed.insert(m.id) {
                            by_commit = true;
                        }
                    }
                }
            }
            if !addressed.is_empty() {
                let mut e = mk("comment_addressed", "needs_you");
                let n = addressed.len() as u64;
                e.count = Some(n);
                let how = match (by_reply, by_commit) {
                    (true, true) => "a reply and a new commit",
                    (true, false) => "a reply",
                    _ => "a new commit",
                };
                e.summary = format!(
                    "{} of your comments on {label} \"{}\" look addressed ({how}).",
                    n, new.title
                );
                out.push(e);
            }
        }
    }

    // CI on my PR: the aggregate crossing into failed (or back to passed).
    if new.mine {
        let before = old.map(|o| check_state(&o.checks)).unwrap_or("pending");
        let after = check_state(&new.checks);
        if after == "fail" && before != "fail" {
            let mut e = mk("ci_failed", "needs_you");
            let names = failed_names(&new.checks);
            e.count = Some(names.len() as u64);
            e.summary = format!(
                "CI failed on {label} \"{}\": {}.",
                new.title,
                names.join(", ")
            );
            out.push(e);
        } else if after == "pass" && before != "pass" && old.is_some() {
            let mut e = mk("ci_passed", "info");
            e.summary = format!("CI passed on {label} \"{}\".", new.title);
            out.push(e);
        }
    }

    // Ending states.
    if let Some(o) = old {
        if o.state == "open" && new.state == "merged" {
            let mut e = mk("merged", if new.mine { "good_news" } else { "info" });
            e.summary = format!("{label} \"{}\" was merged.", new.title);
            out.push(e);
        } else if o.state == "open" && new.state == "closed" {
            let mut e = mk("closed", "info");
            e.summary = format!("{label} \"{}\" was closed without merging.", new.title);
            out.push(e);
        }
    }
}

impl PrSnap {
    fn author_or(&self, fallback: &str) -> String {
        if self.author.is_empty() {
            fallback.to_string()
        } else {
            self.author.clone()
        }
    }
}

fn ticket_events(
    key: &str,
    old: Option<&TicketSnap>,
    new: &TicketSnap,
    me: &Me,
    out: &mut Vec<Event>,
) {
    let mk = |t: &str, tone: &str| event("ticket", key, &new.summary, &new.url, t, tone);
    match old {
        None => {
            let mut e = mk("ticket_added", "info");
            e.to = Some(new.status.clone());
            e.summary = format!(
                "{key} \"{}\" is new on the board ({}).",
                new.summary, new.status
            );
            out.push(e);
        }
        Some(o) => {
            if o.status != new.status {
                let mut e = mk("status_changed", "info");
                e.from = Some(o.status.clone());
                e.to = Some(new.status.clone());
                e.summary = format!(
                    "{key} \"{}\" moved from {} to {}.",
                    new.summary, o.status, new.status
                );
                out.push(e);
            }
        }
    }
    let was_mine = old
        .map(|o| same(o.assignee.as_deref().unwrap_or(""), &me.jira))
        .unwrap_or(false);
    let now_mine = same(new.assignee.as_deref().unwrap_or(""), &me.jira);
    if now_mine && !was_mine {
        let mut e = mk("assigned", "info");
        e.summary = format!("{key} \"{}\" was assigned to you.", new.summary);
        out.push(e);
    }
}

fn invalid(message: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, message)
}

/// The whole `inbox/diff` answer.
pub fn diff(params: &Value) -> Result<Value, RpcErrorObject> {
    let side = |key: &str| -> Result<Side, RpcErrorObject> {
        match params.get(key) {
            None | Some(Value::Null) => Ok(Side::default()),
            Some(v) => serde_json::from_value(v.clone())
                .map_err(|e| invalid(format!("'inbox/diff' param '{key}' is malformed: {e}"))),
        }
    };
    let old = side("old")?;
    let new = side("new")?;
    let me: Me = match params.get("me") {
        None | Some(Value::Null) => Me::default(),
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| invalid(format!("'inbox/diff' param 'me' is malformed: {e}")))?,
    };
    let compares: BTreeMap<String, Value> = match params.get("compares") {
        None | Some(Value::Null) => BTreeMap::new(),
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| invalid(format!("'inbox/diff' param 'compares' is malformed: {e}")))?,
    };

    let mut events = Vec::new();
    let mut needed = Vec::new();
    let mut baseline = json!({ "prs": false, "tickets": false });

    // A PR source is compared only when both sides exist; a failed source (no `new`) says nothing.
    if let Some(new_prs) = &new.prs {
        match &old.prs {
            None => baseline["prs"] = json!(true),
            Some(old_prs) => {
                for (key, snap) in new_prs {
                    pr_events(
                        key,
                        old_prs.get(key),
                        snap,
                        &me,
                        &compares,
                        &mut needed,
                        &mut events,
                    );
                }
            }
        }
    }
    if let Some(new_tickets) = &new.tickets {
        match &old.tickets {
            None => baseline["tickets"] = json!(true),
            Some(old_tickets) => {
                for (key, snap) in new_tickets {
                    ticket_events(key, old_tickets.get(key), snap, &me, &mut events);
                }
            }
        }
    }
    Ok(json!({ "events": events, "compareNeeded": needed, "baseline": baseline }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> Value {
        let text = match name {
            "compare" => include_str!("../test-fixtures/inbox/compare.json"),
            "pr_before" => include_str!("../test-fixtures/inbox/pr_before.json"),
            "pr_after" => include_str!("../test-fixtures/inbox/pr_after.json"),
            _ => panic!("unknown fixture {name}"),
        };
        serde_json::from_str(text).unwrap()
    }

    fn types(answer: &Value) -> Vec<String> {
        answer["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["type"].as_str().unwrap().to_string())
            .collect()
    }

    fn side(prs: Value) -> Value {
        json!({ "prs": prs })
    }

    const KEY: &str = "ghe.example.test/acme/widget-api#7";

    fn base_pr() -> Value {
        fixture("pr_before")
    }

    fn with(mut pr: Value, patch: Value) -> Value {
        for (k, v) in patch.as_object().unwrap() {
            pr[k] = v.clone();
        }
        pr
    }

    fn run(old: Value, new: Value) -> Value {
        diff(&json!({
            "old": side(json!({ KEY: old })),
            "new": side(json!({ KEY: new })),
            "me": { "github": "alice-dev", "jira": "Alice Dev" },
        }))
        .unwrap()
    }

    #[test]
    fn identical_snapshots_give_no_events() {
        let answer = run(base_pr(), base_pr());
        assert_eq!(answer["events"].as_array().unwrap().len(), 0);
        assert_eq!(answer["compareNeeded"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn a_missing_old_side_is_a_baseline_not_a_flood_of_events() {
        let answer = diff(&json!({ "new": side(json!({ KEY: fixture("pr_after") })), "me": { "github": "alice-dev" } })).unwrap();
        assert_eq!(answer["events"].as_array().unwrap().len(), 0);
        assert_eq!(answer["baseline"]["prs"], true);
    }

    #[test]
    fn a_failed_source_is_not_an_empty_one() {
        // The new side has no `prs` at all (the fetch failed): nothing is compared, nothing is "closed".
        let answer = diff(&json!({ "old": side(json!({ KEY: base_pr() })), "new": {} })).unwrap();
        assert_eq!(answer["events"].as_array().unwrap().len(), 0);
        // An honestly empty list (the PR is simply gone from the feed) is also no event: only a state change reports.
        let answer =
            diff(&json!({ "old": side(json!({ KEY: base_pr() })), "new": side(json!({})) }))
                .unwrap();
        assert_eq!(answer["events"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn head_sha_moving_asks_for_compare_then_reports_files_and_diffstat() {
        let params = json!({
            "old": side(json!({ KEY: fixture("pr_before") })),
            "new": side(json!({ KEY: fixture("pr_after") })),
            "me": { "github": "alice-dev" },
        });
        let first = diff(&params).unwrap();
        let needed = first["compareNeeded"].as_array().unwrap();
        assert_eq!(needed.len(), 1);
        assert_eq!(
            needed[0]["from"],
            "1111111111111111111111111111111111111111"
        );
        assert_eq!(needed[0]["to"], "2222222222222222222222222222222222222222");

        let mut second_params = params.clone();
        second_params["compares"] = json!({ KEY: fixture("compare") });
        let second = diff(&second_params).unwrap();
        assert_eq!(second["compareNeeded"].as_array().unwrap().len(), 0);
        let commits = second["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "new_commits")
            .unwrap();
        assert_eq!(commits["compared"], true);
        assert_eq!(commits["count"], 2);
        assert_eq!(commits["files"].as_array().unwrap().len(), 3);
        assert_eq!(commits["additions"], 40 + 6);
        assert_eq!(commits["deletions"], 3 + 2 + 12);
        assert_eq!(commits["actor"], "bob-dev");
        assert!(commits["summary"].as_str().unwrap().contains("2 commits"));
        assert!(commits["summary"].as_str().unwrap().contains("3 files"));
    }

    #[test]
    fn typed_events_from_the_recorded_before_and_after() {
        let mut params = json!({
            "old": side(json!({ KEY: fixture("pr_before") })),
            "new": side(json!({ KEY: fixture("pr_after") })),
            "me": { "github": "alice-dev" },
        });
        params["compares"] = json!({ KEY: fixture("compare") });
        let answer = diff(&params).unwrap();
        let got = types(&answer);
        // Review requested stays on (no new event), a new mention, a plain comment, changes requested, new commits, CI failed.
        for want in [
            "new_commits",
            "new_comment",
            "mentioned",
            "changes_requested",
            "ci_failed",
        ] {
            assert!(got.contains(&want.to_string()), "missing {want} in {got:?}");
        }
        assert!(!got.contains(&"review_requested".to_string()));
        let ci = answer["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "ci_failed")
            .unwrap();
        assert_eq!(ci["tone"], "needs_you");
        assert!(ci["summary"].as_str().unwrap().contains("lint"));
        let changes = answer["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "changes_requested")
            .unwrap();
        assert_eq!(changes["actor"], "carol-dev");
    }

    #[test]
    fn my_own_comments_and_reviews_are_not_news() {
        let new = with(
            base_pr(),
            json!({
                "comments": [{ "id": 900, "user": "alice-dev", "mentionsMe": false }],
                "reviews": [{ "id": 901, "user": "alice-dev", "state": "approved" }],
            }),
        );
        assert_eq!(run(base_pr(), new)["events"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn approved_and_merged_are_good_news_on_my_pr_only() {
        let approved = with(
            base_pr(),
            json!({ "reviews": [{ "id": 5, "user": "carol-dev", "state": "approved" }] }),
        );
        let answer = run(base_pr(), approved.clone());
        assert_eq!(types(&answer), vec!["approved"]);
        assert_eq!(answer["events"][0]["tone"], "good_news");

        let merged = with(approved.clone(), json!({ "state": "merged" }));
        let answer = run(approved, merged.clone());
        assert_eq!(types(&answer), vec!["merged"]);
        assert_eq!(answer["events"][0]["tone"], "good_news");

        // Someone else's PR: a review on it is not mine to be glad about, and its merge is only information.
        let theirs = with(base_pr(), json!({ "mine": false }));
        let theirs_approved = with(
            theirs.clone(),
            json!({ "reviews": [{ "id": 5, "user": "carol-dev", "state": "approved" }] }),
        );
        assert!(run(theirs.clone(), theirs_approved)
            .get("events")
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty());
        let answer = run(theirs.clone(), with(theirs, json!({ "state": "merged" })));
        assert_eq!(answer["events"][0]["tone"], "info");
    }

    #[test]
    fn closed_without_merge_is_closed() {
        let answer = run(base_pr(), with(base_pr(), json!({ "state": "closed" })));
        assert_eq!(types(&answer), vec!["closed"]);
        assert_eq!(answer["events"][0]["tone"], "info");
    }

    #[test]
    fn review_requested_and_assigned_fire_when_the_flag_turns_on() {
        let off = with(
            base_pr(),
            json!({ "mine": false, "reviewRequested": false, "assigned": false }),
        );
        let on = with(
            off.clone(),
            json!({ "reviewRequested": true, "assigned": true }),
        );
        let answer = run(off, on);
        assert_eq!(types(&answer), vec!["review_requested", "assigned"]);
        assert_eq!(answer["events"][0]["tone"], "needs_you");
    }

    #[test]
    fn a_pr_new_to_the_feed_after_the_baseline_reports_its_review_request() {
        let answer = diff(&json!({
            "old": side(json!({})),
            "new": side(json!({ KEY: with(base_pr(), json!({ "mine": false, "reviewRequested": true })) })),
        }))
        .unwrap();
        assert_eq!(types(&answer), vec!["review_requested"]);
    }

    #[test]
    fn ci_passing_is_reported_once_and_only_when_it_changes() {
        let pending = with(
            base_pr(),
            json!({ "checks": [{ "name": "lint", "conclusion": null }] }),
        );
        let pass = with(
            base_pr(),
            json!({ "checks": [{ "name": "lint", "conclusion": "success" }] }),
        );
        assert_eq!(types(&run(pending, pass.clone())), vec!["ci_passed"]);
        assert!(types(&run(pass.clone(), pass)).is_empty());
    }

    #[test]
    fn a_mention_notification_with_nothing_else_new_is_a_mention() {
        let old = with(base_pr(), json!({ "mentionAt": "2026-10-07T08:00:00Z" }));
        let new = with(base_pr(), json!({ "mentionAt": "2026-10-07T09:00:00Z" }));
        assert_eq!(types(&run(old, new)), vec!["mentioned"]);
    }

    #[test]
    fn tickets_added_moved_and_assigned() {
        let t = |key: &str, status: &str, who: Option<&str>| json!({ "key": key, "summary": format!("{key} work"), "status": status, "assignee": who, "url": "" });
        let answer = diff(&json!({
            "old": { "tickets": { "ABC-1": t("ABC-1", "To Do", None), "ABC-2": t("ABC-2", "To Do", Some("Bob Dev")) } },
            "new": { "tickets": {
                "ABC-1": t("ABC-1", "In Progress", Some("Alice Dev")),
                "ABC-2": t("ABC-2", "To Do", Some("Bob Dev")),
                "ABC-3": t("ABC-3", "Backlog", None),
            } },
            "me": { "jira": "alice dev" },
        }))
        .unwrap();
        assert_eq!(
            types(&answer),
            vec!["status_changed", "assigned", "ticket_added"]
        );
        assert_eq!(answer["events"][0]["from"], "To Do");
        assert_eq!(answer["events"][0]["to"], "In Progress");
        assert!(answer["events"][0]["summary"]
            .as_str()
            .unwrap()
            .contains("moved from To Do to In Progress"));
    }

    #[test]
    fn every_event_type_the_brief_names_is_one_this_module_can_emit() {
        // The list is the contract with the extension; a typo here would silently drop a sound.
        let mut seen: BTreeSet<&str> = BTreeSet::new();
        for t in EVENT_TYPES {
            seen.insert(t);
        }
        assert_eq!(seen.len(), 14);
    }

    #[test]
    fn same_input_same_output_in_the_same_order() {
        let params = json!({
            "old": side(json!({ KEY: fixture("pr_before") })),
            "new": side(json!({ KEY: fixture("pr_after") })),
            "me": { "github": "alice-dev" },
            "compares": { KEY: fixture("compare") },
        });
        assert_eq!(diff(&params).unwrap(), diff(&params).unwrap());
    }

    #[test]
    fn malformed_params_are_invalid_params_not_a_panic() {
        assert!(diff(&json!({ "old": 5 })).is_err());
        assert!(diff(&json!({ "new": { "prs": [] } })).is_err());
    }

    #[test]
    fn check_state_reads_pending_pass_and_fail() {
        let c = |n: &str, x: Option<&str>| CheckSnap {
            name: n.into(),
            conclusion: x.map(String::from),
        };
        assert_eq!(check_state(&[]), "pending");
        assert_eq!(
            check_state(&[c("a", Some("success")), c("b", None)]),
            "pending"
        );
        assert_eq!(
            check_state(&[c("a", Some("success")), c("b", Some("skipped"))]),
            "pass"
        );
        assert_eq!(
            check_state(&[c("a", Some("success")), c("b", Some("failure"))]),
            "fail"
        );
    }

    #[test]
    fn a_reply_to_my_comment_is_comment_addressed() {
        let mine =
            json!({ "id": 50, "user": "alice-dev", "mentionsMe": false, "path": "src/client.js" });
        let old = with(base_pr(), json!({ "comments": [mine.clone()] }));
        let reply = json!({ "id": 51, "user": "bob-dev", "mentionsMe": false, "replyTo": 50 });
        let new = with(base_pr(), json!({ "comments": [mine, reply] }));
        let answer = run(old, new);
        let got = types(&answer);
        assert!(got.contains(&"comment_addressed".to_string()), "{got:?}");
        let e = answer["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "comment_addressed")
            .unwrap();
        assert_eq!(e["count"], 1);
        assert!(e["summary"].as_str().unwrap().contains("a reply"));
    }

    #[test]
    fn a_commit_touching_the_commented_file_is_comment_addressed_but_another_file_is_not() {
        let touched =
            json!({ "id": 60, "user": "alice-dev", "mentionsMe": false, "path": "src/client.js" });
        let other =
            json!({ "id": 61, "user": "alice-dev", "mentionsMe": false, "path": "docs/readme.md" });
        let old = with(
            base_pr(),
            json!({ "comments": [touched.clone(), other.clone()] }),
        );
        let new = with(
            base_pr(),
            json!({ "comments": [touched, other], "headSha": "ffffffffffffffffffffffffffffffffffffffff" }),
        );
        let mut params = json!({
            "old": side(json!({ KEY: old })),
            "new": side(json!({ KEY: new })),
            "me": { "github": "alice-dev" },
        });
        // Before the compare is known: nothing is claimed.
        let first = diff(&params).unwrap();
        assert!(!types(&first).contains(&"comment_addressed".to_string()));
        params["compares"] = json!({ KEY: fixture("compare") });
        let second = diff(&params).unwrap();
        let e = second["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "comment_addressed")
            .expect("comment_addressed");
        assert_eq!(e["count"], 1);
        assert!(e["summary"].as_str().unwrap().contains("a new commit"));
    }

    #[test]
    fn someone_elses_comment_being_answered_is_not_comment_addressed() {
        let theirs =
            json!({ "id": 70, "user": "carol-dev", "mentionsMe": false, "path": "src/client.js" });
        let old = with(base_pr(), json!({ "comments": [theirs.clone()] }));
        let reply = json!({ "id": 71, "user": "bob-dev", "mentionsMe": false, "replyTo": 70 });
        let new = with(base_pr(), json!({ "comments": [theirs, reply] }));
        assert!(!types(&run(old, new)).contains(&"comment_addressed".to_string()));
    }
}
