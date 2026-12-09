//! D2: the audit export. One calendar month (UTC) of PRs, ledger decisions,
//! spend units and trace ids, as markdown and JSON.
//!
//! Sources, all under `<storage>/`: `decision-ledger.jsonl` (jobs-decision),
//! `spend.jsonl` (this crate) and `traces/` (jobs-trace). A trace has no
//! timestamp of its own, so it belongs to the month of the `run` row the
//! spend log wrote when that run began; traces with no such row are counted
//! as unattributed rather than guessed into a month.
//!
//! Every string that came from a ledger row or a trace passes through one
//! `Redactor` for the whole export, so a ticket key is the same placeholder
//! everywhere in it. Spend is counted units only; cost is "unavailable".

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use jobs_decision::{Ledger, LedgerRow};
use jobs_incident::sanitize::{KnownValues, Redactor};
use jobs_trace::{Trace, TraceStore};
use serde_json::{json, Value};

use crate::spend::{totals, SpendLog, SpendRow};

#[derive(Debug)]
pub enum AuditError {
    BadMonth(String),
    Ledger(String),
    Io(String),
}

impl std::fmt::Display for AuditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AuditError::BadMonth(m) => write!(f, "month must look like 2026-09, got '{m}'"),
            AuditError::Ledger(m) => write!(f, "could not read the decision ledger: {m}"),
            AuditError::Io(m) => write!(f, "audit export I/O error: {m}"),
        }
    }
}

impl std::error::Error for AuditError {}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AuditTotals {
    pub decisions: u64,
    pub approvals: u64,
    pub ledger_rows: u64,
    pub runs: u64,
    pub model_requests: u64,
    pub failed_model_requests: u64,
    pub input_chars: u64,
    pub output_chars: u64,
    pub budget_breaches: u64,
    pub prs: u64,
    pub traces: u64,
}

pub struct AuditExport {
    pub month: String,
    pub totals: AuditTotals,
    pub json: Value,
    pub markdown: String,
}

/// Unix seconds of 00:00 UTC on the first of `year`-`month`
/// (Howard Hinnant's days_from_civil).
fn month_start(year: i64, month: u32) -> u64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    (days * 86_400).max(0) as u64
}

/// `[start, end)` in Unix seconds for `YYYY-MM`.
pub fn month_range(month: &str) -> Result<(u64, u64), AuditError> {
    let bad = || AuditError::BadMonth(month.to_string());
    let (y, m) = month.split_once('-').ok_or_else(bad)?;
    let year: i64 = y.parse().map_err(|_| bad())?;
    let mon: u32 = m.parse().map_err(|_| bad())?;
    if y.len() != 4 || m.len() != 2 || !(1..=12).contains(&mon) || year < 1970 {
        return Err(bad());
    }
    let (ny, nm) = if mon == 12 {
        (year + 1, 1)
    } else {
        (year, mon + 1)
    };
    Ok((month_start(year, mon), month_start(ny, nm)))
}

struct PrEntry {
    run: String,
    ticket: String,
    url: String,
    branch: String,
    source: &'static str,
}

const WITHHELD: &str = "(withheld by trace sanitizer)";

fn prs_from_trace(t: &Trace, red: &mut Redactor) -> Vec<PrEntry> {
    let run = red.redact(&t.run_id);
    let ticket = red.redact(&t.ticket_id);
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for e in &t.events {
        let (url, branch, source) = match (e.port.as_str(), &e.output) {
            ("agent.poll", Some(v)) => {
                let ok = &v["ok"];
                if ok["status"] != "pr_opened" {
                    continue;
                }
                (
                    ok["pr_url"].as_str().unwrap_or("").to_string(),
                    ok["branch"].as_str().unwrap_or("").to_string(),
                    "agent.poll",
                )
            }
            ("pr.open", Some(v)) => match v["ok"].as_str() {
                Some(u) => (u.to_string(), String::new(), "pr.open"),
                None => continue,
            },
            // Output withheld by the trace sanitizer; the event still says a
            // PR was opened, so it is counted and its URL marked withheld.
            ("agent.poll", None) if e.output_preview.contains("pr_opened") => {
                (WITHHELD.to_string(), String::new(), "agent.poll")
            }
            _ => continue,
        };
        let dedup = if url == WITHHELD {
            format!("withheld#{}", e.seq)
        } else {
            url.clone()
        };
        if !seen.insert(dedup) {
            continue;
        }
        out.push(PrEntry {
            run: run.clone(),
            ticket: ticket.clone(),
            url: if url == WITHHELD {
                url
            } else {
                red.redact(&url)
            },
            branch: red.redact(&branch),
            source,
        });
    }
    out
}

fn decision_json(r: &LedgerRow, red: &mut Redactor) -> Value {
    json!({
        "id": red.redact(&r.id),
        "ticket": red.redact(&r.ticket_id),
        "kind": r.kind,
        "choice": red.redact(&r.choice),
        "optionsOffered": r.options.len(),
        "why": r.why.as_ref().map(|w| red.redact(w)),
        "outcome": r.outcome.as_ref().map(|o| red.redact(o)),
        "at": r.at,
    })
}

/// Build the export for `month` (`YYYY-MM`) from what is under `storage`.
pub fn export_month(
    storage: &Path,
    month: &str,
    known: KnownValues,
) -> Result<AuditExport, AuditError> {
    let (start, end) = month_range(month)?;
    let in_month = |at: u64| at >= start && at < end;
    let mut red = Redactor::new(known);

    // Decisions: the ledger.
    let ledger = Ledger::open(storage.join("decision-ledger.jsonl"))
        .map_err(|e| AuditError::Ledger(e.to_string()))?;
    let rows: Vec<&LedgerRow> = ledger.all().iter().filter(|r| in_month(r.at)).collect();
    let decisions: Vec<Value> = rows.iter().map(|r| decision_json(r, &mut red)).collect();

    // Spend: the spend log.
    let (spend_all, unreadable) = SpendLog::for_storage(storage).read_all();
    let spend: Vec<&SpendRow> = spend_all.iter().filter(|r| in_month(r.at)).collect();
    let st = totals(spend.iter().copied());
    let mut per_run: Vec<(String, u64, u64, u64)> = Vec::new();
    for r in spend.iter().filter(|r| r.kind == "call") {
        match per_run.iter_mut().find(|p| p.0 == r.run_id) {
            Some(p) => {
                p.1 += 1;
                p.2 += r.in_chars;
                p.3 += r.out_chars;
            }
            None => per_run.push((r.run_id.clone(), 1, r.in_chars, r.out_chars)),
        }
    }
    let spend_runs: Vec<Value> = per_run
        .iter()
        .map(|(run, n, i, o)| {
            json!({"run": red.redact(run), "requests": n, "inputChars": i, "outputChars": o})
        })
        .collect();

    // Traces and PRs: traces whose run began in this month.
    let month_runs: BTreeSet<&str> = spend
        .iter()
        .filter(|r| r.kind == "run")
        .map(|r| r.run_id.as_str())
        .collect();
    let store = TraceStore::for_storage(&storage.to_string_lossy());
    let mut trace_ids = Vec::new();
    let mut prs = Vec::new();
    let mut unattributed = 0u64;
    let mut unreadable_traces = 0u64;
    for id in store.list() {
        if !month_runs.contains(id.as_str()) {
            let began_any = spend_all.iter().any(|r| r.kind == "run" && r.run_id == id);
            if !began_any {
                unattributed += 1;
            }
            continue;
        }
        match store.load(&id) {
            Ok(t) => {
                trace_ids.push(red.redact(&id));
                prs.extend(prs_from_trace(&t, &mut red));
            }
            Err(_) => unreadable_traces += 1,
        }
    }

    let totals = AuditTotals {
        decisions: rows.iter().filter(|r| r.kind == "decision").count() as u64,
        approvals: rows.iter().filter(|r| r.kind == "approval").count() as u64,
        ledger_rows: rows.len() as u64,
        runs: st.runs,
        model_requests: st.requests,
        failed_model_requests: st.failed_requests,
        input_chars: st.in_chars,
        output_chars: st.out_chars,
        budget_breaches: st.breaches,
        prs: prs.len() as u64,
        traces: trace_ids.len() as u64,
    };

    let pr_json: Vec<Value> = prs
        .iter()
        .map(|p| {
            json!({"run": p.run, "ticket": p.ticket, "url": p.url, "branch": p.branch, "source": p.source})
        })
        .collect();

    let json = json!({
        "month": month,
        "totals": {
            "decisions": totals.decisions,
            "approvals": totals.approvals,
            "ledgerRows": totals.ledger_rows,
            "runs": totals.runs,
            "modelRequests": totals.model_requests,
            "failedModelRequests": totals.failed_model_requests,
            "inputChars": totals.input_chars,
            "outputChars": totals.output_chars,
            "budgetBreaches": totals.budget_breaches,
            "prs": totals.prs,
            "traces": totals.traces,
        },
        "spend": {
            "unit": "counted model requests and characters (vscode.lm reports no token or dollar figure)",
            "cost": "unavailable",
            "perRun": spend_runs,
        },
        "decisions": decisions,
        "prs": pr_json,
        "traceIds": trace_ids,
        "gaps": {
            "tracesWithoutRunRow": unattributed,
            "unreadableTraces": unreadable_traces,
            "unreadableSpendLines": unreadable,
        },
    });

    let markdown = render_markdown(month, &totals, &json);
    Ok(AuditExport {
        month: month.to_string(),
        totals,
        json,
        markdown,
    })
}

fn cell(s: &str) -> String {
    s.replace('|', "\\|").replace(['\n', '\r'], " ")
}

fn render_markdown(month: &str, t: &AuditTotals, j: &Value) -> String {
    let mut m = String::new();
    let _ = writeln!(m, "# J.O.B.S audit export, {month}\n");
    let _ = writeln!(
        m,
        "Company values are redacted. Cost is unavailable: Copilot via vscode.lm reports no dollar figure, so spend is counted in requests and characters.\n"
    );
    let _ = writeln!(m, "## Totals\n");
    let _ = writeln!(m, "| Item | Count |\n| --- | ---: |");
    for (k, v) in [
        ("Pull requests", t.prs),
        ("Decisions", t.decisions),
        ("Approvals", t.approvals),
        ("Runs started", t.runs),
        ("Model requests", t.model_requests),
        ("Failed model requests", t.failed_model_requests),
        ("Input characters", t.input_chars),
        ("Output characters", t.output_chars),
        ("Budget breaches", t.budget_breaches),
        ("Traces", t.traces),
    ] {
        let _ = writeln!(m, "| {k} | {v} |");
    }
    let _ = writeln!(m, "\n## Pull requests\n");
    let prs = j["prs"].as_array().cloned().unwrap_or_default();
    if prs.is_empty() {
        let _ = writeln!(m, "None.");
    }
    for p in &prs {
        let _ = writeln!(
            m,
            "- {} (run {}, ticket {}, branch {})",
            cell(p["url"].as_str().unwrap_or("")),
            cell(p["run"].as_str().unwrap_or("")),
            cell(p["ticket"].as_str().unwrap_or("")),
            cell(p["branch"].as_str().unwrap_or("-")),
        );
    }
    let _ = writeln!(m, "\n## Decisions\n");
    let ds = j["decisions"].as_array().cloned().unwrap_or_default();
    if ds.is_empty() {
        let _ = writeln!(m, "None.");
    } else {
        let _ = writeln!(
            m,
            "| Kind | Ticket | Choice | Outcome |\n| --- | --- | --- | --- |"
        );
    }
    for d in &ds {
        let _ = writeln!(
            m,
            "| {} | {} | {} | {} |",
            cell(d["kind"].as_str().unwrap_or("")),
            cell(d["ticket"].as_str().unwrap_or("")),
            cell(d["choice"].as_str().unwrap_or("")),
            cell(d["outcome"].as_str().unwrap_or("-")),
        );
    }
    let _ = writeln!(m, "\n## Spend per run\n");
    let runs = j["spend"]["perRun"].as_array().cloned().unwrap_or_default();
    if runs.is_empty() {
        let _ = writeln!(m, "None.");
    } else {
        let _ = writeln!(
            m,
            "| Run | Requests | Input chars | Output chars |\n| --- | ---: | ---: | ---: |"
        );
    }
    for r in &runs {
        let _ = writeln!(
            m,
            "| {} | {} | {} | {} |",
            cell(r["run"].as_str().unwrap_or("")),
            r["requests"],
            r["inputChars"],
            r["outputChars"]
        );
    }
    let _ = writeln!(m, "\n## Trace ids\n");
    let ids = j["traceIds"].as_array().cloned().unwrap_or_default();
    if ids.is_empty() {
        let _ = writeln!(m, "None.");
    }
    for id in &ids {
        let _ = writeln!(m, "- {}", cell(id.as_str().unwrap_or("")));
    }
    let g = &j["gaps"];
    let _ = writeln!(
        m,
        "\n## Gaps\n\nTraces without a run row: {}. Unreadable traces: {}. Unreadable spend lines: {}.",
        g["tracesWithoutRunRow"], g["unreadableTraces"], g["unreadableSpendLines"]
    );
    m
}

/// Write `audit-<month>.md` and `.json` into `out_dir` (default
/// `<storage>/audit/`). Returns the two paths.
pub fn write_export(
    storage: &Path,
    month: &str,
    out_dir: Option<&Path>,
    known: KnownValues,
) -> Result<(PathBuf, PathBuf), AuditError> {
    let export = export_month(storage, month, known)?;
    let dir = out_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| storage.join("audit"));
    fs::create_dir_all(&dir).map_err(|e| AuditError::Io(e.to_string()))?;
    let md = dir.join(format!("audit-{month}.md"));
    let js = dir.join(format!("audit-{month}.json"));
    fs::write(&md, &export.markdown).map_err(|e| AuditError::Io(e.to_string()))?;
    let text =
        serde_json::to_string_pretty(&export.json).map_err(|e| AuditError::Io(e.to_string()))?;
    fs::write(&js, text).map_err(|e| AuditError::Io(e.to_string()))?;
    Ok((md, js))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn month_range_is_half_open_and_handles_december() {
        let (s, e) = month_range("2026-09").unwrap();
        assert_eq!(e - s, 30 * 86_400);
        let (s, e) = month_range("2026-12").unwrap();
        assert_eq!(e - s, 31 * 86_400);
        let (s, e) = month_range("2024-02").unwrap();
        assert_eq!(e - s, 29 * 86_400);
        assert_eq!(month_range("1970-01").unwrap().0, 0);
    }

    #[test]
    fn bad_months_are_rejected() {
        for m in ["2026", "2026-13", "26-09", "2026-9", "x-y", ""] {
            assert!(month_range(m).is_err(), "{m}");
        }
    }
}
