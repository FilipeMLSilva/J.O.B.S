//! C6 over the bridge (the design notes Stage C): the standup summary and Jira
//! worklog entries, each one approved before it is posted. Jira itself is the
//! TS extension's (through the Atlassian MCP, wrapped in the provenance
//! marker), so this process never touches the network.
//!
//! - `standup/summary { storagePath, sinceMs?, untilMs?, nowMs?, label? }`:
//!   the standup text and the proposed worklog entries, built from the editor
//!   record and the decision ledger by `jobs-standup`. Deterministic, 0 model
//!   requests (the answer says so in `modelRequests`). Posts nothing.
//! - `standup/propose { same window params }`: stores one draft per entry and
//!   raises ONE approval popup per entry (the A7 popup, three options plus
//!   Other). Posts nothing. An entry's time already posted for the same
//!   stretch is not proposed again; only new minutes are.
//! - `standup/authorized { storagePath }`: the drafts whose popup was answered
//!   with option 1 (the log option) since the draft was made, not yet posted,
//!   and not superseded, with the exact stored entry. This is the only thing
//!   that can authorise a post; Hold, Discard, "Other" and an unanswered popup
//!   authorise nothing, and a draft edited on disk after it was drafted is
//!   skipped.
//! - `standup/posted { storagePath, decisionId }`: the extension reports the
//!   worklog was posted; the draft can never be authorised again.
//!
//! The popup has its own `WorklogPost` decision kind with its own post / hold
//! / discard actions, so a worklog ledger row is never mistaken for a PR
//! review in audit or C9's calibration; `authorized` checks the label the
//! human was actually shown, exactly as C2's `approves_post` does.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_core::control::{KillSwitch, STOPPED_REFUSAL};
use jobs_decision::{Ledger, LedgerRow};
use jobs_pipeline::dev::decision::{Decision, DecisionAction, DecisionKind, DecisionOption};
use jobs_pipeline::review::draft::body_hash;
use jobs_record::RecordStore;
use jobs_standup::{build, Standup, Window, WorklogEntry};
use serde_json::{json, Value};

use crate::decision_rpc::{persist_decision, SharedState};

const DRAFT_DIR: &str = "worklog-drafts";
const LEDGER_FILE: &str = "decision-ledger.jsonl";
const RECORD_FILE: &str = "record.jsonl";
const STORE_ERROR: i64 = -32071;
const DAY_MS: u64 = 86_400_000;

pub const LOG_LABEL: &str = "Log this time on the ticket in Jira";
pub const HOLD_LABEL: &str = "Hold: log nothing for now";
pub const DISCARD_LABEL: &str = "Discard this entry";

pub fn dispatch(
    state: SharedState,
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "standup/summary" => Some(handle_summary(params)),
        "standup/propose" => Some(handle_propose(&state, params, &kill_switch)),
        "standup/authorized" => Some(handle_authorized(params, &kill_switch)),
        "standup/posted" => Some(handle_posted(params)),
        _ => None,
    }
}

fn invalid_params(message: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, message)
}

fn store_error(err: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(STORE_ERROR, err.to_string())
}

fn required<'a>(params: &'a Value, method: &str, key: &str) -> Result<&'a str, RpcErrorObject> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string '{key}'")))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn window_of(params: &Value) -> (Window, String) {
    let now = params
        .get("nowMs")
        .and_then(Value::as_u64)
        .unwrap_or_else(now_ms);
    let until = params.get("untilMs").and_then(Value::as_u64).unwrap_or(now);
    let since = params
        .get("sinceMs")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| until.saturating_sub(DAY_MS));
    let label = params
        .get("label")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "{} to {} (UTC)",
                jobs_standup::iso_utc_ms(since).get(..16).unwrap_or(""),
                jobs_standup::iso_utc_ms(until).get(..16).unwrap_or("")
            )
        });
    (
        Window {
            since_ms: since,
            until_ms: until,
        },
        label,
    )
}

fn standup_for(storage: &str, params: &Value) -> Result<Standup, RpcErrorObject> {
    let (window, label) = window_of(params);
    let dir = Path::new(storage);
    let record_path = dir.join(RECORD_FILE);
    let events = if record_path.exists() {
        RecordStore::open(&record_path)
            .map_err(store_error)?
            .all()
            .to_vec()
    } else {
        Vec::new()
    };
    let ledger_path = dir.join(LEDGER_FILE);
    let rows: Vec<LedgerRow> = if ledger_path.exists() {
        Ledger::open(&ledger_path)
            .map_err(store_error)?
            .all()
            .to_vec()
    } else {
        Vec::new()
    };
    Ok(build(&events, &rows, window, &label))
}

fn entry_json(e: &WorklogEntry) -> Value {
    json!({
        "key": e.key, "startedMs": e.started_ms, "minutes": e.minutes,
        "timeSpent": e.time_spent(), "comment": e.comment,
    })
}

fn handle_summary(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = required(params, "standup/summary", "storagePath")?;
    let s = standup_for(storage, params)?;
    Ok(json!({
        "text": s.text,
        "entries": s.entries.iter().map(entry_json).collect::<Vec<_>>(),
        "unattributedMinutes": s.unattributed_minutes,
        "decisions": s.decisions,
        "eventCount": s.event_count,
        "modelRequests": s.model_requests,
    }))
}

// ------------------------------------------------------------------ drafts

fn draft_path(storage: &str, decision_id: &str) -> PathBuf {
    Path::new(storage)
        .join(DRAFT_DIR)
        .join(format!("{}.json", body_hash(decision_id)))
}

fn read_draft(path: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

fn write_draft(path: &Path, record: &Value) -> Result<(), RpcErrorObject> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(store_error)?;
    }
    fs::write(path, record.to_string()).map_err(store_error)
}

fn all_drafts(storage: &str) -> Vec<(PathBuf, Value)> {
    let dir = Path::new(storage).join(DRAFT_DIR);
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).collect())
        .unwrap_or_default();
    files.sort();
    files
        .into_iter()
        .filter_map(|p| read_draft(&p).map(|v| (p, v)))
        .collect()
}

fn stretch_of(entry: &WorklogEntry) -> String {
    format!("{}|{}", entry.key, entry.started_ms)
}

fn draft_identity(key: &str, stretch_started: u64, minutes: u64, comment: &str) -> String {
    format!("{key}|{stretch_started}|{minutes}|{comment}")
}

fn decision_for(id: String, entry: &WorklogEntry) -> Decision {
    Decision::build(
        id,
        entry.key.clone(),
        DecisionKind::WorklogPost,
        format!("Log {} on {} in Jira?", entry.time_spent(), entry.key),
        format!(
            "Recorded editor time on {}: {}. It posts as one Jira worklog entry marked 'Written by J.O.B.S'.",
            entry.key, entry.comment
        ),
        [
            DecisionOption::new(LOG_LABEL, 0.50, true, DecisionAction::PostWorklog),
            DecisionOption::new(HOLD_LABEL, 0.30, false, DecisionAction::HoldWorklog),
            DecisionOption::new(DISCARD_LABEL, 0.20, false, DecisionAction::DiscardWorklog),
        ],
    )
    .expect("a worklog decision is not a SensitiveTicket decision")
}

fn handle_propose(
    state: &SharedState,
    params: &Value,
    kill_switch: &KillSwitch,
) -> Result<Value, RpcErrorObject> {
    let storage = required(params, "standup/propose", "storagePath")?;
    if kill_switch.is_stopped() {
        return Ok(json!({ "status": "refused", "message": STOPPED_REFUSAL, "drafts": [] }));
    }
    let s = standup_for(storage, params)?;
    if s.entries.is_empty() {
        return Ok(json!({
            "status": "nothing_to_log", "drafts": [], "alreadyPosted": [],
            "unattributedMinutes": s.unattributed_minutes,
            "message": "No time could be attributed to a ticket in this window, so there is nothing to log.",
        }));
    }
    let existing = all_drafts(storage);
    let mut drafts = Vec::new();
    let mut already = Vec::new();
    for entry in &s.entries {
        let stretch = stretch_of(entry);
        let posted: u64 = existing
            .iter()
            .filter(|(_, d)| d["stretch"] == json!(stretch) && d["posted"] == json!(true))
            .filter_map(|(_, d)| d["minutes"].as_u64())
            .sum();
        if posted >= entry.minutes {
            already.push(entry.key.clone());
            continue;
        }
        let proposed = WorklogEntry {
            minutes: entry.minutes - posted,
            ..entry.clone()
        };
        let identity = draft_identity(
            &proposed.key,
            proposed.started_ms,
            proposed.minutes,
            &proposed.comment,
        );
        let hash = body_hash(&identity);
        let id = format!("{}:worklog:{hash}", proposed.key);
        // An older unposted draft for the same stretch is replaced by this one.
        for (path, mut old) in existing.iter().cloned() {
            if old["stretch"] == json!(stretch)
                && old["posted"] != json!(true)
                && old["decisionId"] != json!(id)
            {
                old["superseded"] = json!(true);
                write_draft(&path, &old)?;
            }
        }
        write_draft(
            &draft_path(storage, &id),
            &json!({
                "decisionId": id, "key": proposed.key, "stretch": stretch,
                "startedMs": proposed.started_ms, "minutes": proposed.minutes,
                "comment": proposed.comment, "timeSpent": proposed.time_spent(),
                "startedIso": proposed.started_iso(), "entryHash": hash,
                "createdAt": now_ms(), "posted": false,
            }),
        )?;
        let payload = persist_decision(state, &decision_for(id.clone(), &proposed))?;
        drafts.push(json!({
            "decisionId": id, "key": proposed.key, "timeSpent": proposed.time_spent(),
            "minutes": proposed.minutes, "comment": proposed.comment, "decision": payload,
        }));
    }
    let status = if drafts.is_empty() {
        "nothing_to_log"
    } else {
        "awaiting_approval"
    };
    Ok(json!({
        "status": status, "drafts": drafts, "alreadyPosted": already,
        "unattributedMinutes": s.unattributed_minutes,
    }))
}

/// The newest ledger row for `id` made at or after `since`.
fn answer_for(storage: &str, id: &str, since: u64) -> Option<(String, Vec<String>)> {
    let ledger = Ledger::open(Path::new(storage).join(LEDGER_FILE)).ok()?;
    ledger
        .all()
        .iter()
        .rev()
        .find(|row| row.id == id && row.at >= since)
        .map(|row| {
            (
                row.choice.clone(),
                row.options.iter().map(|o| o.label.clone()).collect(),
            )
        })
}

/// True only for option 1 on a popup whose option 1 was the log option.
fn approves_log(choice: &str, labels: &[String]) -> bool {
    choice == "option:1" && labels.first().map(String::as_str) == Some(LOG_LABEL)
}

fn handle_authorized(params: &Value, kill_switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    let storage = required(params, "standup/authorized", "storagePath")?;
    if kill_switch.is_stopped() {
        return Ok(json!({ "authorized": [], "waiting": 0, "refused": STOPPED_REFUSAL }));
    }
    let mut authorized = Vec::new();
    let mut waiting = 0u64;
    for (_, d) in all_drafts(storage) {
        if d["posted"] == json!(true) || d["superseded"] == json!(true) {
            continue;
        }
        let (Some(id), Some(key), Some(comment), Some(hash)) = (
            d["decisionId"].as_str(),
            d["key"].as_str(),
            d["comment"].as_str(),
            d["entryHash"].as_str(),
        ) else {
            continue;
        };
        let (Some(started), Some(minutes)) = (d["startedMs"].as_u64(), d["minutes"].as_u64())
        else {
            continue;
        };
        if body_hash(&draft_identity(key, started, minutes, comment)) != hash {
            continue; // altered after it was drafted
        }
        match answer_for(storage, id, d["createdAt"].as_u64().unwrap_or(0)) {
            None => waiting += 1,
            Some((choice, labels)) => {
                if approves_log(&choice, &labels) {
                    authorized.push(json!({
                        "decisionId": id, "key": key, "timeSpent": d["timeSpent"],
                        "minutes": minutes, "startedIso": d["startedIso"],
                        "comment": comment, "runId": format!("worklog-{hash}"),
                    }));
                }
            }
        }
    }
    Ok(json!({ "authorized": authorized, "waiting": waiting }))
}

fn handle_posted(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = required(params, "standup/posted", "storagePath")?;
    let id = required(params, "standup/posted", "decisionId")?;
    let path = draft_path(storage, id);
    let Some(mut record) = read_draft(&path) else {
        return Ok(json!({ "status": "unknown", "message": format!("no draft for '{id}'") }));
    };
    record["posted"] = json!(true);
    record["postedAt"] = json!(now_ms());
    write_draft(&path, &record)?;
    Ok(json!({ "status": "recorded" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decision_rpc::{dispatch_with_state, new_state};
    use jobs_record::{Event, EventKind, Source};

    const MIN: u64 = 60_000;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-standup-rpc-{}-{name}", std::process::id())),
        );
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn init(d: &Path) -> SharedState {
        let state = new_state();
        let mut dd = dispatch_with_state(state.clone(), KillSwitch::new());
        dd(
            "decision/init",
            &json!({ "storagePath": d.to_string_lossy() }),
        )
        .unwrap()
        .unwrap();
        state
    }

    fn answer(state: &SharedState, id: &str, answer: Value) {
        let mut dd = dispatch_with_state(state.clone(), KillSwitch::new());
        dd("decision/answer", &json!({ "id": id, "answer": answer }))
            .unwrap()
            .unwrap();
    }

    /// 50 minutes on ABC-1, 20 on DEF-2, in one day of the record.
    fn seed(d: &Path, extra_minutes: u64) {
        let mut rec = RecordStore::open(d.join(RECORD_FILE)).unwrap();
        let ev = |kind, source, s: &str, at_min: u64| {
            Event::new(source, kind, s, 1_000_000 + at_min * MIN)
        };
        for e in [
            ev(EventKind::GitBranch, Source::Git, "jobs/ABC-1-limiter", 0),
            ev(EventKind::FileSave, Source::File, "a.rs", 10),
            ev(EventKind::FileSave, Source::File, "a.rs", 20),
            ev(EventKind::FileSave, Source::File, "b.rs", 30),
            ev(EventKind::FileSave, Source::File, "b.rs", 40),
            ev(
                EventKind::FileSave,
                Source::File,
                "b.rs",
                50 + extra_minutes,
            ),
            ev(
                EventKind::GitBranch,
                Source::Git,
                "jobs/DEF-2-fix",
                60 + extra_minutes,
            ),
            ev(
                EventKind::FileSave,
                Source::File,
                "c.rs",
                70 + extra_minutes,
            ),
            ev(
                EventKind::FileSave,
                Source::File,
                "c.rs",
                80 + extra_minutes,
            ),
        ] {
            rec.append(e).unwrap();
        }
    }

    /// Back on ABC-1 for 10 more minutes later the same day.
    fn back_to_abc(rec: &mut RecordStore) {
        rec.append(Event::new(
            Source::Git,
            EventKind::GitBranch,
            "jobs/ABC-1-limiter",
            1_000_000 + 85 * MIN,
        ))
        .unwrap();
        rec.append(Event::new(
            Source::File,
            EventKind::FileSave,
            "z.rs",
            1_000_000 + 95 * MIN,
        ))
        .unwrap();
    }

    fn window(d: &Path) -> Value {
        json!({
            "storagePath": d.to_string_lossy(),
            "sinceMs": 0, "untilMs": 1_000_000 + 24 * 60 * MIN, "label": "test day",
        })
    }

    fn authorized(d: &Path) -> Value {
        handle_authorized(
            &json!({ "storagePath": d.to_string_lossy() }),
            &KillSwitch::new(),
        )
        .unwrap()
    }

    #[test]
    fn the_summary_is_built_from_the_record_with_no_model_request() {
        let d = dir("summary");
        seed(&d, 0);
        let r = handle_summary(&window(&d)).unwrap();
        assert_eq!(r["modelRequests"], 0);
        let entries = r["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["key"], "ABC-1");
        assert_eq!(entries[0]["timeSpent"], "1h");
        assert_eq!(entries[1]["key"], "DEF-2");
        assert!(r["text"].as_str().unwrap().contains("# Standup: test day"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn an_empty_record_gives_a_summary_and_nothing_to_propose() {
        let d = dir("empty");
        let state = init(&d);
        let r = handle_summary(&window(&d)).unwrap();
        assert!(r["text"].as_str().unwrap().contains("Nothing was recorded"));
        let p = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        assert_eq!(p["status"], "nothing_to_log");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn propose_raises_one_popup_per_entry_and_authorises_nothing() {
        let d = dir("propose");
        seed(&d, 0);
        let state = init(&d);
        let r = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        assert_eq!(r["status"], "awaiting_approval");
        let drafts = r["drafts"].as_array().unwrap();
        assert_eq!(drafts.len(), 2);
        for dr in drafts {
            assert_eq!(dr["decision"]["options"].as_array().unwrap().len(), 3);
            assert_eq!(dr["decision"]["options"][0]["label"], LOG_LABEL);
        }
        assert_eq!(authorized(&d)["authorized"].as_array().unwrap().len(), 0);
        assert_eq!(authorized(&d)["waiting"], 2);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn only_the_log_answer_authorises_and_each_entry_is_decided_alone() {
        let cases: [(&str, Value, usize); 4] = [
            ("log", json!({"kind":"chosen","option":1,"why":null}), 1),
            ("hold", json!({"kind":"chosen","option":2,"why":null}), 0),
            ("discard", json!({"kind":"chosen","option":3,"why":null}), 0),
            (
                "other",
                json!({"kind":"other","text":"log it, trust me","why":null}),
                0,
            ),
        ];
        for (name, answer_value, expected) in cases {
            let d = dir(&format!("answer-{name}"));
            seed(&d, 0);
            let state = init(&d);
            let r = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
            // answer ONLY the first entry (ABC-1)
            let id = r["drafts"][0]["decisionId"].as_str().unwrap().to_string();
            answer(&state, &id, answer_value);
            let a = authorized(&d);
            assert_eq!(
                a["authorized"].as_array().unwrap().len(),
                expected,
                "{name}"
            );
            assert_eq!(
                a["waiting"], 1,
                "{name}: the other entry is still unanswered"
            );
            if expected == 1 {
                let item = &a["authorized"][0];
                assert_eq!(item["key"], "ABC-1");
                assert_eq!(item["timeSpent"], "1h");
                assert!(item["runId"].as_str().unwrap().starts_with("worklog-"));
                assert!(item["startedIso"].as_str().unwrap().ends_with("+0000"));
            }
            let _ = fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn a_worklog_ledger_row_carries_the_worklog_kind_not_review_post() {
        let d = dir("ledger-kind");
        seed(&d, 0);
        let state = init(&d);
        let r = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        let first = &r["drafts"][0];
        assert_eq!(first["decision"]["kind"], "worklog_post");
        assert_eq!(first["decision"]["options"][0]["action"], "post_worklog");
        let id = first["decisionId"].as_str().unwrap().to_string();
        answer(&state, &id, json!({"kind":"chosen","option":1,"why":null}));
        let ledger = Ledger::open(d.join(LEDGER_FILE)).unwrap();
        let row = ledger
            .all()
            .iter()
            .find(|row| row.id == id)
            .cloned()
            .unwrap();
        assert_eq!(row.features["decision_kind"], "worklog_post");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_posted_entry_is_never_authorised_again_and_only_new_minutes_are_proposed() {
        let d = dir("delta");
        seed(&d, 0);
        let state = init(&d);
        let r = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        let id = r["drafts"][0]["decisionId"].as_str().unwrap().to_string();
        answer(&state, &id, json!({"kind":"chosen","option":1,"why":null}));
        assert_eq!(authorized(&d)["authorized"].as_array().unwrap().len(), 1);
        handle_posted(&json!({ "storagePath": d.to_string_lossy(), "decisionId": id })).unwrap();
        assert_eq!(authorized(&d)["authorized"].as_array().unwrap().len(), 0);

        // The same window again: ABC-1 is already fully posted.
        let again = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        assert_eq!(again["alreadyPosted"][0], "ABC-1");
        assert!(again["drafts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|x| x["key"] != "ABC-1"));

        // More time on ABC-1 later in the day: only the 10 new minutes.
        let mut rec = RecordStore::open(d.join(RECORD_FILE)).unwrap();
        back_to_abc(&mut rec);
        let more = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        let abc = more["drafts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["key"] == "ABC-1")
            .cloned()
            .unwrap();
        assert_eq!(abc["minutes"], 10);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_new_proposal_supersedes_the_old_unposted_draft_for_the_same_stretch() {
        let d = dir("supersede");
        seed(&d, 0);
        let state = init(&d);
        let first = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        let old_id = first["drafts"][0]["decisionId"]
            .as_str()
            .unwrap()
            .to_string();
        answer(
            &state,
            &old_id,
            json!({"kind":"chosen","option":1,"why":null}),
        );
        let mut rec = RecordStore::open(d.join(RECORD_FILE)).unwrap();
        back_to_abc(&mut rec);
        handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        // the older approved-but-unposted draft no longer authorises (it would double-count)
        let a = authorized(&d);
        assert!(a["authorized"]
            .as_array()
            .unwrap()
            .iter()
            .all(|x| x["decisionId"] != json!(old_id)));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_draft_edited_on_disk_after_drafting_is_not_authorised() {
        let d = dir("tamper");
        seed(&d, 0);
        let state = init(&d);
        let r = handle_propose(&state, &window(&d), &KillSwitch::new()).unwrap();
        let id = r["drafts"][0]["decisionId"].as_str().unwrap().to_string();
        answer(&state, &id, json!({"kind":"chosen","option":1,"why":null}));
        let path = draft_path(&d.to_string_lossy(), &id);
        let mut rec = read_draft(&path).unwrap();
        rec["minutes"] = json!(600);
        write_draft(&path, &rec).unwrap();
        assert_eq!(authorized(&d)["authorized"].as_array().unwrap().len(), 0);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn stopped_refuses_to_propose_and_to_authorise() {
        let d = dir("stopped");
        seed(&d, 0);
        let state = init(&d);
        let ks = KillSwitch::new();
        let r = handle_propose(&state, &window(&d), &ks).unwrap();
        let id = r["drafts"][0]["decisionId"].as_str().unwrap().to_string();
        answer(&state, &id, json!({"kind":"chosen","option":1,"why":null}));
        ks.stop_all();
        assert_eq!(
            handle_propose(&state, &window(&d), &ks).unwrap()["status"],
            "refused"
        );
        let a = handle_authorized(&json!({ "storagePath": d.to_string_lossy() }), &ks).unwrap();
        assert_eq!(a["authorized"].as_array().unwrap().len(), 0);
        assert!(a["refused"].is_string());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn missing_params_are_invalid_params() {
        assert_eq!(
            handle_summary(&json!({})).unwrap_err().code,
            error_codes::INVALID_PARAMS
        );
        assert_eq!(
            handle_posted(&json!({ "storagePath": "x" }))
                .unwrap_err()
                .code,
            error_codes::INVALID_PARAMS
        );
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch(new_state(), KillSwitch::new());
        assert!(d("docs/search", &json!({})).is_none());
    }
}
