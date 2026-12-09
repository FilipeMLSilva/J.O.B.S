//! jobs-health: D6 of the design notes Stage D.
//!
//! One health report with **six fixed sections, every run** -- an empty
//! section says so instead of disappearing:
//!
//! 1. Summary for stakeholders (plain language, counts only)
//! 2. Audit findings (the checks; also what the wizard's Verify step reads)
//! 3. Activity (last 30 days)
//! 4. Spend and budget (counted units; cost is "unavailable")
//! 5. Incidents
//! 6. Curate list (housekeeping a person should do)
//!
//! [`collect`] reads what is on disk under the storage directory into
//! [`Inputs`]; [`build`] turns inputs into a [`HealthReport`] and is pure, so
//! tests drive it with fixture states. Nothing here calls a model or the
//! network. The report is meant to be handed to people outside the lab, so
//! free text from disk (incident file names) is reduced to a closed set of
//! component slugs, the repo list is numbered rather than named, every
//! remaining dynamic string passes through the incident `Redactor`, and the
//! finished text is checked for secret shapes before it is returned.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_audit::{totals, SpendLog};
use jobs_context::instructions::{plan_repo, Action};
use jobs_decision::Ledger;
use jobs_incident::sanitize::{KnownValues, Redactor};
use jobs_incident::{format_iso8601, unix_now_secs};
use jobs_trace::TraceStore;

pub const WINDOW_DAYS: u64 = 30;
const DAY: u64 = 86_400;
/// A decision with no recorded outcome after this many days is worth closing.
pub const STALE_DECISION_DAYS: u64 = 14;
/// More saved traces than this is worth pruning.
pub const TRACE_PRUNE_AT: usize = 200;

/// The six section headings, in order. A report that does not contain exactly
/// these, once each, in this order, is a bug (and is tested for).
pub const SECTION_TITLES: [&str; 6] = [
    "## 1. Summary for stakeholders",
    "## 2. Audit findings",
    "## 3. Activity (last 30 days)",
    "## 4. Spend and budget",
    "## 5. Incidents",
    "## 6. Curate list",
];

/// The only component names an incident file name can contribute to a report.
const KNOWN_SYSTEMS: [&str; 5] = [
    "jobs-pipeline-dev",
    "jobs-pipeline-po",
    "jobs-core-sidecar",
    "bridge",
    "wizard",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    Ok,
    Warn,
    Fail,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Ok => "ok",
            Severity::Warn => "warn",
            Severity::Fail => "fail",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub id: &'static str,
    pub severity: Severity,
    pub label: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LedgerState {
    /// No ledger file yet (nothing has been decided).
    Absent,
    /// The file exists but does not parse.
    Unreadable,
    Readable {
        decisions_30d: u64,
        approvals_30d: u64,
        /// Rows older than [`STALE_DECISION_DAYS`] with no recorded outcome.
        open_old: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RepoState {
    /// A generated instructions block exists but the repo's detection has moved on.
    pub stale: bool,
    /// A hand-edited block or broken markers: needs a person.
    pub conflict: bool,
    /// Neither file exists yet.
    pub missing: bool,
}

/// Everything the report is built from. Counts and flags only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inputs {
    pub now: u64,
    pub storage_present: bool,
    pub spend_unreadable: u64,
    pub runs_30d: u64,
    pub requests_30d: u64,
    pub failed_requests_30d: u64,
    pub in_chars_30d: u64,
    pub out_chars_30d: u64,
    pub breaches_30d: u64,
    pub breaches_today: u64,
    pub requests_today: u64,
    pub ledger: LedgerState,
    /// (unix seconds, component slug) per incident report file.
    pub incidents: Vec<(u64, String)>,
    pub traces: usize,
    pub repos: Vec<RepoState>,
}

impl Inputs {
    /// A fresh install: nothing recorded yet.
    pub fn empty(now: u64) -> Self {
        Self {
            now,
            storage_present: false,
            spend_unreadable: 0,
            runs_30d: 0,
            requests_30d: 0,
            failed_requests_30d: 0,
            in_chars_30d: 0,
            out_chars_30d: 0,
            breaches_30d: 0,
            breaches_today: 0,
            requests_today: 0,
            ledger: LedgerState::Absent,
            incidents: Vec::new(),
            traces: 0,
            repos: Vec::new(),
        }
    }
}

// --- reading the disk -------------------------------------------------------

/// Unix seconds of a civil date (Howard Hinnant's days_from_civil).
fn unix_from_civil(y: i64, m: u32, d: u32, hh: u64, mm: u64, ss: u64) -> u64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    (days.max(0) as u64) * DAY + hh * 3600 + mm * 60 + ss
}

/// `2026-09-29T12-03-22Z_jobs-pipeline-dev_poll.report.md` -> (unix, slug).
/// Unknown component names become "other": a file name is never echoed.
fn parse_incident_name(name: &str) -> Option<(u64, String)> {
    let stem = name.strip_suffix(".report.md")?;
    let stamp = stem.get(..20)?;
    let b = stamp.as_bytes();
    if b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b'-'
        || b[16] != b'-'
        || b[19] != b'Z'
    {
        return None;
    }
    let num = |r: std::ops::Range<usize>| stamp.get(r)?.parse::<u64>().ok();
    let ts = unix_from_civil(
        num(0..4)? as i64,
        num(5..7)? as u32,
        num(8..10)? as u32,
        num(11..13)?,
        num(14..16)?,
        num(17..19)?,
    );
    let rest = stem.get(21..).unwrap_or("");
    let system = KNOWN_SYSTEMS
        .iter()
        .find(|s| rest.starts_with(&format!("{s}_")) || rest == **s)
        .map(|s| (*s).to_string())
        .unwrap_or_else(|| "other".to_string());
    Some((ts, system))
}

/// Read the storage directory (and any repos to check) into [`Inputs`].
/// Never creates or modifies anything.
pub fn collect(storage: &Path, now: u64, repos: &[PathBuf]) -> Inputs {
    let mut i = Inputs::empty(now);
    i.storage_present = storage.is_dir();
    let since = now.saturating_sub(WINDOW_DAYS * DAY);

    let (rows, unreadable) = SpendLog::for_storage(storage).read_all();
    i.spend_unreadable = unreadable as u64;
    let window = totals(rows.iter().filter(|r| r.at >= since && r.at <= now));
    i.runs_30d = window.runs;
    i.requests_30d = window.requests;
    i.failed_requests_30d = window.failed_requests;
    i.in_chars_30d = window.in_chars;
    i.out_chars_30d = window.out_chars;
    i.breaches_30d = window.breaches;
    let today = totals(rows.iter().filter(|r| r.at / DAY == now / DAY));
    i.breaches_today = today.breaches;
    i.requests_today = today.requests;

    let ledger_path = storage.join("decision-ledger.jsonl");
    i.ledger = if !ledger_path.is_file() {
        LedgerState::Absent
    } else {
        match Ledger::open(&ledger_path) {
            Err(_) => LedgerState::Unreadable,
            Ok(l) => {
                let stale_before = now.saturating_sub(STALE_DECISION_DAYS * DAY);
                let in_window = |at: u64| at >= since && at <= now;
                LedgerState::Readable {
                    decisions_30d: l
                        .all()
                        .iter()
                        .filter(|r| in_window(r.at) && r.kind == "decision")
                        .count() as u64,
                    approvals_30d: l
                        .all()
                        .iter()
                        .filter(|r| in_window(r.at) && r.kind == "approval")
                        .count() as u64,
                    open_old: l
                        .all()
                        .iter()
                        .filter(|r| {
                            r.kind == "decision" && r.outcome.is_none() && r.at < stale_before
                        })
                        .count() as u64,
                }
            }
        }
    };

    i.incidents = fs::read_dir(storage.join("incident-reports"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str().and_then(parse_incident_name))
        .collect();
    i.incidents.sort();

    i.traces = TraceStore::new(storage.join("traces")).list().len();

    i.repos = repos
        .iter()
        .map(|dir| {
            let plans = plan_repo(dir);
            RepoState {
                stale: plans.iter().any(|p| p.stale),
                conflict: plans.iter().any(|p| p.action == Action::Conflict),
                missing: plans.iter().all(|p| p.action == Action::Create),
            }
        })
        .collect();
    i
}

// --- the checks ---------------------------------------------------------------

fn finding(id: &'static str, severity: Severity, label: &str, detail: String) -> Finding {
    Finding {
        id,
        severity,
        label: label.to_string(),
        detail,
    }
}

fn incidents_since(i: &Inputs, days: u64) -> Vec<&(u64, String)> {
    let since = i.now.saturating_sub(days * DAY);
    i.incidents.iter().filter(|(t, _)| *t >= since).collect()
}

/// The audit: a fixed list of checks, each answering ok, warn or fail.
/// This is also what the wizard's Verify step reads (`health/audit`).
pub fn audit(i: &Inputs) -> Vec<Finding> {
    let mut f = Vec::new();

    f.push(if i.storage_present {
        finding(
            "storage",
            Severity::Ok,
            "Storage",
            "J.O.B.S storage is present.".into(),
        )
    } else {
        finding(
            "storage",
            Severity::Warn,
            "Storage",
            "No J.O.B.S storage found yet; nothing has run on this machine.".into(),
        )
    });

    f.push(if i.spend_unreadable == 0 {
        finding(
            "spend-log",
            Severity::Ok,
            "Spend log",
            "Every spend-log line is readable.".into(),
        )
    } else {
        finding(
            "spend-log",
            Severity::Warn,
            "Spend log",
            format!(
                "{} spend-log line(s) could not be read; usage counts may be low.",
                i.spend_unreadable
            ),
        )
    });

    f.push(if i.breaches_30d == 0 {
        finding(
            "budget",
            Severity::Ok,
            "Budget",
            "No run was stopped by the budget.".into(),
        )
    } else {
        finding(
            "budget",
            Severity::Warn,
            "Budget",
            format!(
                "{} run(s) stopped by the budget in the last {WINDOW_DAYS} days ({} today).",
                i.breaches_30d, i.breaches_today
            ),
        )
    });

    let failing = i.requests_30d >= 8 && i.failed_requests_30d * 4 > i.requests_30d;
    f.push(if failing {
        finding(
            "model-requests",
            Severity::Warn,
            "Model requests",
            format!(
                "{} of {} model requests failed in the last {WINDOW_DAYS} days.",
                i.failed_requests_30d, i.requests_30d
            ),
        )
    } else {
        finding(
            "model-requests",
            Severity::Ok,
            "Model requests",
            format!(
                "{} of {} model requests failed in the last {WINDOW_DAYS} days.",
                i.failed_requests_30d, i.requests_30d
            ),
        )
    });

    let week = incidents_since(i, 7).len();
    f.push(if week >= 5 {
        finding(
            "incidents",
            Severity::Fail,
            "Incidents",
            format!("{week} incident reports in the last 7 days."),
        )
    } else if week > 0 {
        finding(
            "incidents",
            Severity::Warn,
            "Incidents",
            format!("{week} incident report(s) in the last 7 days."),
        )
    } else {
        finding(
            "incidents",
            Severity::Ok,
            "Incidents",
            "No incident reports in the last 7 days.".into(),
        )
    });

    f.push(match &i.ledger {
        LedgerState::Absent => finding("ledger", Severity::Ok, "Decision ledger", "No decisions recorded yet.".into()),
        LedgerState::Unreadable => finding(
            "ledger",
            Severity::Fail,
            "Decision ledger",
            "The decision ledger exists but cannot be read.".into(),
        ),
        LedgerState::Readable { open_old, .. } if *open_old > 0 => finding(
            "ledger",
            Severity::Warn,
            "Decision ledger",
            format!("{open_old} decision(s) older than {STALE_DECISION_DAYS} days have no recorded outcome."),
        ),
        LedgerState::Readable { .. } => {
            finding("ledger", Severity::Ok, "Decision ledger", "The ledger reads cleanly.".into())
        }
    });

    f.push(finding(
        "traces",
        Severity::Ok,
        "Run traces",
        format!("{} run trace(s) saved.", i.traces),
    ));

    if !i.repos.is_empty() {
        let conflicts = i.repos.iter().filter(|r| r.conflict).count();
        let stale = i.repos.iter().filter(|r| r.stale).count();
        let missing = i.repos.iter().filter(|r| r.missing).count();
        let (sev, detail) = if conflicts > 0 {
            (Severity::Warn, format!("{conflicts} of {} repo(s) have an edited or broken instructions block that needs a person.", i.repos.len()))
        } else if stale > 0 {
            (
                Severity::Warn,
                format!(
                    "{stale} of {} repo(s) have instructions older than their detected setup.",
                    i.repos.len()
                ),
            )
        } else if missing > 0 {
            (
                Severity::Warn,
                format!(
                    "{missing} of {} repo(s) have no generated instructions yet.",
                    i.repos.len()
                ),
            )
        } else {
            (
                Severity::Ok,
                format!("All {} repo(s) have current instructions.", i.repos.len()),
            )
        };
        f.push(finding(
            "repo-instructions",
            sev,
            "Repo instructions",
            detail,
        ));
    }
    f
}

/// ok = no check failed outright (warnings do not fail Verify).
pub fn audit_ok(findings: &[Finding]) -> bool {
    findings.iter().all(|f| f.severity != Severity::Fail)
}

/// The curate list: housekeeping a person should do. Never empty in the
/// rendered report ("Nothing to curate." stands in).
pub fn curate(i: &Inputs) -> Vec<String> {
    let mut c = Vec::new();
    let old_cut = i.now.saturating_sub(WINDOW_DAYS * DAY);
    let old = i.incidents.iter().filter(|(t, _)| *t < old_cut).count();
    if old > 0 {
        c.push(format!(
            "Archive {old} incident report(s) older than {WINDOW_DAYS} days."
        ));
    }
    if i.spend_unreadable > 0 {
        c.push(format!(
            "Inspect or repair {} unreadable line(s) in the spend log.",
            i.spend_unreadable
        ));
    }
    if let LedgerState::Readable { open_old, .. } = &i.ledger {
        if *open_old > 0 {
            c.push(format!("Record the outcome of {open_old} decision(s) older than {STALE_DECISION_DAYS} days."));
        }
    }
    if matches!(i.ledger, LedgerState::Unreadable) {
        c.push("Repair or restore the decision ledger before the next run.".to_string());
    }
    if i.traces > TRACE_PRUNE_AT {
        c.push(format!("Prune old run traces ({} saved).", i.traces));
    }
    if i.breaches_30d > 0 {
        c.push(format!(
            "Review the budget limits: {} run(s) were stopped by them.",
            i.breaches_30d
        ));
    }
    for (n, r) in i.repos.iter().enumerate() {
        let n = n + 1;
        if r.conflict {
            c.push(format!(
                "Repo {n}: resolve the edited or broken instructions block by hand."
            ));
        } else if r.stale {
            c.push(format!(
                "Repo {n}: regenerate its instructions (J.O.B.S: Generate repo instructions)."
            ));
        } else if r.missing {
            c.push(format!(
                "Repo {n}: generate its instructions (J.O.B.S: Generate repo instructions)."
            ));
        }
    }
    c
}

// --- the report ---------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Healthy,
    Attention,
    Broken,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Healthy => "healthy",
            Status::Attention => "needs attention",
            Status::Broken => "broken",
        }
    }
}

#[derive(Debug, Clone)]
pub struct HealthReport {
    pub markdown: String,
    pub findings: Vec<Finding>,
    pub curate: Vec<String>,
    pub status: Status,
    /// How many of the six fixed headings the markdown carries (always 6).
    pub sections: usize,
    /// One sentence for a status line or the wizard.
    pub summary_line: String,
}

impl HealthReport {
    pub fn ok(&self) -> bool {
        audit_ok(&self.findings)
    }
}

fn bullets(lines: &[String]) -> String {
    lines
        .iter()
        .map(|l| format!("- {l}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Build the report. `known` is the optional set of company values the
/// redactor should remove as whole units (the same set the audit export takes).
pub fn build(i: &Inputs, known: KnownValues) -> HealthReport {
    let mut red = Redactor::new(known);
    let findings = audit(i);
    let curate_list = curate(i);
    let fails = findings
        .iter()
        .filter(|f| f.severity == Severity::Fail)
        .count();
    let warns = findings
        .iter()
        .filter(|f| f.severity == Severity::Warn)
        .count();
    let status = if fails > 0 {
        Status::Broken
    } else if warns > 0 {
        Status::Attention
    } else {
        Status::Healthy
    };
    // "J.O.B.S is needs attention" read wrongly (found by the real-window E2E): the verb belongs to the wording.
    let who = match status {
        Status::Attention => "J.O.B.S needs attention".to_string(),
        other => format!("J.O.B.S is {}", other.as_str()),
    };
    let summary_line = format!(
        "{who}: {} check(s) ok, {warns} warning(s), {fails} failure(s).",
        findings.len() - warns - fails
    );

    // 1. Summary
    let week = incidents_since(i, 7).len();
    let (decisions, approvals) = match &i.ledger {
        LedgerState::Readable {
            decisions_30d,
            approvals_30d,
            ..
        } => (*decisions_30d, *approvals_30d),
        _ => (0, 0),
    };
    let summary = bullets(&[
        format!("Status: {}.", status.as_str()),
        format!("{} pipeline run(s) started in the last {WINDOW_DAYS} days.", i.runs_30d),
        format!("{decisions} decision(s) and {approvals} approval(s) were recorded."),
        format!("{week} incident report(s) in the last 7 days; {} warning(s) and {fails} failure(s) in the audit.", warns),
        if curate_list.is_empty() {
            "Nothing needs curating.".to_string()
        } else {
            format!("{} housekeeping item(s) are listed in section 6.", curate_list.len())
        },
    ]);

    // 2. Audit findings
    let audit_md = findings
        .iter()
        .map(|f| format!("- [{}] {}: {}", f.severity.as_str(), f.label, f.detail))
        .collect::<Vec<_>>()
        .join("\n");

    // 3. Activity
    let activity = bullets(&[
        format!("Runs started: {}.", i.runs_30d),
        format!("Decisions recorded: {decisions}; approvals: {approvals}."),
        format!("Run traces saved: {}.", i.traces),
    ]);

    // 4. Spend
    let spend = bullets(&[
        format!(
            "Model requests: {} ({} failed); {} today.",
            i.requests_30d, i.failed_requests_30d, i.requests_today
        ),
        format!(
            "Characters sent: {}; received: {}.",
            i.in_chars_30d, i.out_chars_30d
        ),
        format!(
            "Budget stops: {} ({} today).",
            i.breaches_30d, i.breaches_today
        ),
        "Cost: unavailable (Copilot reports no dollar figure; only counted units are shown)."
            .to_string(),
    ]);

    // 5. Incidents
    let mut by_system: Vec<(String, usize)> = Vec::new();
    for (_, s) in incidents_since(i, WINDOW_DAYS) {
        match by_system.iter_mut().find(|(n, _)| n == s) {
            Some((_, c)) => *c += 1,
            None => by_system.push((s.clone(), 1)),
        }
    }
    by_system.sort();
    let incidents = if by_system.is_empty() {
        format!("No incident reports in the last {WINDOW_DAYS} days.")
    } else {
        bullets(
            &by_system
                .iter()
                .map(|(s, c)| format!("{}: {c} report(s)", red.redact(s)))
                .collect::<Vec<_>>(),
        )
    };

    // 6. Curate
    let curate_md = if curate_list.is_empty() {
        "Nothing to curate.".to_string()
    } else {
        bullets(&curate_list)
    };

    let mut md = format!(
        "# J.O.B.S health report\n\nGenerated: {} (UTC). Window: last {WINDOW_DAYS} days.\n\n",
        format_iso8601(i.now)
    );
    for (title, body) in SECTION_TITLES
        .iter()
        .zip([summary, audit_md, activity, spend, incidents, curate_md])
    {
        md.push_str(title);
        md.push_str("\n\n");
        md.push_str(&body);
        md.push_str("\n\n");
    }
    // Belt and braces: counts and fixed phrases cannot carry a credential, but
    // this report is for other people, so fail closed if one ever appears.
    if jobs_guard::secrets::contains_probable_secret(&md) {
        md = red.redact(&md);
    }
    let sections = SECTION_TITLES
        .iter()
        .filter(|t| md.lines().any(|l| l == **t))
        .count();
    HealthReport {
        markdown: md,
        findings,
        curate: curate_list,
        status,
        sections,
        summary_line,
    }
}

/// `health-YYYY-MM-DD.md` for the UTC day containing `now`.
pub fn report_filename(now: u64) -> String {
    format!("health-{}.md", &format_iso8601(now)[..10])
}

/// `<storage>/health/`.
pub fn health_dir(storage: &Path) -> PathBuf {
    storage.join("health")
}

/// Build from disk and write `<storage>/health/health-<date>.md`.
pub fn run(
    storage: &Path,
    repos: &[PathBuf],
    known: KnownValues,
) -> std::io::Result<(HealthReport, PathBuf)> {
    run_at(storage, repos, known, unix_now_secs())
}

pub fn run_at(
    storage: &Path,
    repos: &[PathBuf],
    known: KnownValues,
    now: u64,
) -> std::io::Result<(HealthReport, PathBuf)> {
    let report = build(&collect(storage, now, repos), known);
    let dir = health_dir(storage);
    fs::create_dir_all(&dir)?;
    let path = dir.join(report_filename(now));
    fs::write(&path, &report.markdown)?;
    Ok((report, path))
}
