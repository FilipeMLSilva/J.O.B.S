//! E6 over the bridge (the design notes Stage E): the local record learns
//! behaviour. `learn/*` methods on `serve_with`'s dispatch seam.
//!
//! - `learn/init {storagePath}` -- opens `usage.jsonl` and `learn.json` there.
//! - `learn/record {tool, mode, repo?, kind, outcome, correction?, at?}` -- one
//!   usage event, sanitized by `jobs_record::UsageEvent` (no free text is
//!   stored; the repo is hashed). Ignored while learning is paused.
//! - `learn/analyze {}` -- the deterministic pass; proposals or "not enough
//!   data yet". Writes nothing.
//! - `learn/approve {ids, approved, globalFile?, repoPaths?}` -- the only way a
//!   rule is created. Does nothing unless `approved` is true.
//! - `learn/list`, `learn/edit {id, text, ...}`, `learn/remove {id, ...}`,
//!   `learn/pause {paused}`, `learn/status`.
//!
//! Approve, edit and remove re-render the instructions files from the rule
//! store: the global user-scope file (`globalFile`, probed by the wizard) and,
//! for repo rules, the D4 block of each repo in `repoPaths`. Only J.O.B.S's own
//! marked blocks are written; a hand-edited block is reported as a conflict.

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_context::instructions::{
    detect, learned_rules_in, plan_file_with, plan_global_rules, Action, FileKind,
};
use jobs_learn::{analyze, Analysis, Proposal, RuleStore, Scope};
use jobs_record::{retention_cutoff_ms, RawUsage, UsageStore, DEFAULT_RETENTION_DAYS};
use serde_json::{json, Value};

const LEARN_ERROR: i64 = -32110;
const NOT_INITIALIZED: i64 = -32111;

struct Learn {
    usage: UsageStore,
    rules: RuleStore,
}

type Shared = Arc<Mutex<Option<Learn>>>;

fn invalid(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}
fn failed(msg: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(LEARN_ERROR, msg.to_string())
}

fn s<'a>(p: &'a Value, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str)
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    let shared: Shared = Arc::new(Mutex::new(None));
    move |method, params| {
        if !method.starts_with("learn/") {
            return None;
        }
        Some(handle(&shared, method, params))
    }
}

/// The answer of `learn/tally` from the outcomes of one pattern, OLDEST first (`true` = the person did not push back):
/// the totals, and the newest `last_n` outcomes first as "accepted" or "declined".
fn tally_json(positive: &[bool], last_n: usize) -> Value {
    let last: Vec<&str> = positive
        .iter()
        .rev()
        .take(last_n)
        .map(|p| if *p { "accepted" } else { "declined" })
        .collect();
    let total = positive.len();
    let accepted = positive.iter().filter(|p| **p).count();
    let declined = total - accepted;
    json!({"total": total, "accepted": accepted, "declined": declined, "last": last})
}

fn handle(shared: &Shared, method: &str, p: &Value) -> Result<Value, RpcErrorObject> {
    let mut guard = shared.lock().expect("learn mutex poisoned");
    if method == "learn/init" {
        let dir =
            s(p, "storagePath").ok_or_else(|| invalid("'learn/init' requires 'storagePath'"))?;
        let mut usage = UsageStore::open(Path::new(dir).join("usage.jsonl")).map_err(failed)?;
        let now = p
            .get("nowMs")
            .and_then(Value::as_u64)
            .unwrap_or_else(now_ms);
        let _ = usage.purge_before(retention_cutoff_ms(now, DEFAULT_RETENTION_DAYS));
        let rules = RuleStore::open(Path::new(dir).join("learn.json")).map_err(failed)?;
        let out = json!({"ok": true, "events": usage.all().len(), "paused": rules.state.paused});
        *guard = Some(Learn { usage, rules });
        return Ok(out);
    }
    let l = guard.as_mut().ok_or_else(|| {
        RpcErrorObject::new(
            NOT_INITIALIZED,
            "learning not initialized -- call 'learn/init' first",
        )
    })?;
    match method {
        "learn/record" => {
            if l.rules.state.paused {
                return Ok(json!({"recorded": false, "reason": "paused"}));
            }
            let raw = RawUsage {
                at: p.get("at").and_then(Value::as_u64).unwrap_or_else(now_ms),
                tool: s(p, "tool").unwrap_or(""),
                mode: s(p, "mode").unwrap_or(""),
                repo: s(p, "repo"),
                kind: s(p, "kind").unwrap_or(""),
                outcome: s(p, "outcome").unwrap_or("ok"),
                correction: s(p, "correction"),
            };
            l.usage.record(&raw).map_err(failed)?;
            Ok(json!({"recorded": true}))
        }
        "learn/analyze" => Ok(analysis_json(
            l,
            &analyze(l.usage.all(), &l.rules.known_ids()),
        )),
        "learn/status" => Ok(json!({
            "paused": l.rules.state.paused,
            "events": l.usage.all().len(),
            "rules": l.rules.approved().count(),
        })),
        // How the person answered one pattern, newest first, so J.O.B.S can tell a stable habit from a one-off
        // (the compaction proposals ask this before compacting without asking). Counts only; nothing but what was recorded.
        "learn/tally" => {
            let tool = s(p, "tool").unwrap_or("");
            let mode = s(p, "mode");
            let last_n = p.get("last").and_then(Value::as_u64).unwrap_or(10) as usize;
            let positive: Vec<bool> = l
                .usage
                .all()
                .iter()
                .filter(|e| e.tool == tool && mode.is_none_or(|m| e.mode == m))
                .map(|e| e.is_positive())
                .collect();
            Ok(tally_json(&positive, last_n))
        }
        "learn/list" => Ok(list_json(l)),
        "learn/pause" => {
            let paused = p.get("paused").and_then(Value::as_bool).unwrap_or(true);
            l.rules.set_paused(paused).map_err(failed)?;
            Ok(json!({"paused": paused}))
        }
        "learn/approve" => {
            let approved = p.get("approved").and_then(Value::as_bool).unwrap_or(false);
            if !approved {
                return Ok(json!({"approved": false, "added": [], "written": []}));
            }
            let ids: Vec<&str> = p
                .get("ids")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let proposals: Vec<Proposal> = analyze(l.usage.all(), &l.rules.known_ids())
                .proposals
                .into_iter()
                .filter(|pr| ids.contains(&pr.id.as_str()))
                .collect();
            let mut added = Vec::new();
            for pr in &proposals {
                l.rules.approve(pr).map_err(failed)?;
                added.push(pr.id.clone());
            }
            let sync = sync_files(l, p);
            Ok(json!({"approved": true, "added": added, "sync": sync}))
        }
        "learn/remove" => {
            let id = s(p, "id").ok_or_else(|| invalid("'learn/remove' requires 'id'"))?;
            l.rules.remove(id).map_err(failed)?;
            Ok(json!({"removed": id, "sync": sync_files(l, p)}))
        }
        "learn/edit" => {
            let id = s(p, "id").ok_or_else(|| invalid("'learn/edit' requires 'id'"))?;
            let text = s(p, "text").ok_or_else(|| invalid("'learn/edit' requires 'text'"))?;
            l.rules.edit(id, text).map_err(failed)?;
            Ok(json!({"edited": id, "sync": sync_files(l, p)}))
        }
        other => Err(RpcErrorObject::new(
            error_codes::METHOD_NOT_FOUND,
            format!("unknown method '{other}'"),
        )),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Repo hashes numbered by first appearance in the usage log: `#1`, `#2`, ...
fn repo_number(l: &Learn, hash: &str) -> Option<usize> {
    let mut seen: Vec<&str> = Vec::new();
    for e in l.usage.all() {
        if let Some(r) = e.repo.as_deref() {
            if !seen.contains(&r) {
                seen.push(r);
            }
        }
    }
    seen.iter().position(|r| *r == hash).map(|i| i + 1)
}

fn analysis_json(l: &Learn, a: &Analysis) -> Value {
    json!({
        "status": a.status,
        "message": a.message,
        "paused": l.rules.state.paused,
        "eventsSeen": a.events_seen,
        "cellsTested": a.cells_tested,
        "alpha": a.alpha,
        "repeatsNeeded": a.repeats_needed,
        "proposals": a.proposals.iter().map(|p| json!({
            "id": p.id,
            "scope": p.scope,
            "mode": p.mode,
            "repoNumber": p.repo.as_deref().and_then(|h| repo_number(l, h)),
            "kind": p.kind,
            "tool": p.tool,
            "text": p.text,
            "count": p.count,
            "days": p.days,
            "negative": p.negative,
        })).collect::<Vec<_>>(),
    })
}

fn list_json(l: &Learn) -> Value {
    json!({
        "paused": l.rules.state.paused,
        "removedCount": l.rules.state.rules.len() - l.rules.approved().count(),
        "rules": l.rules.approved().map(|r| json!({
            "id": r.id,
            "scope": r.scope,
            "mode": r.mode,
            "repoNumber": r.repo.as_deref().and_then(|h| repo_number(l, h)),
            "kind": r.kind,
            "tool": r.tool,
            "text": r.text,
            "edited": r.edited,
        })).collect::<Vec<_>>(),
    })
}

/// Re-render the instructions files from the rule store. Called only after
/// an approval, an edit or a removal the person made. Never touches content
/// outside J.O.B.S's marked blocks; a hand-edited block is reported, not overwritten.
fn sync_files(l: &Learn, p: &Value) -> Value {
    let mut written: Vec<String> = Vec::new();
    let mut conflicts: Vec<String> = Vec::new();
    let mut notes: Vec<String> = Vec::new();

    let global = l.rules.global_texts();
    match s(p, "globalFile") {
        Some(f) => {
            let existing = fs::read_to_string(f).ok();
            let plan = plan_global_rules(existing.as_deref(), &global);
            match plan.action {
                Action::Conflict => conflicts.push(format!("global instructions file: {}", plan.reason)),
                a if a.writes() => {
                    let ok = Path::new(f)
                        .parent()
                        .map(fs::create_dir_all)
                        .transpose()
                        .and_then(|_| fs::write(f, &plan.final_content))
                        .is_ok();
                    if ok {
                        written.push("global instructions file".to_string());
                    } else {
                        notes.push("could not write the global instructions file".to_string());
                    }
                }
                _ => {}
            }
        }
        None if !global.is_empty() => {
            notes.push("the global instructions file location is not known yet; run the wizard's Copilot instructions step".to_string())
        }
        None => {}
    }

    let paths: Vec<&str> = p
        .get("repoPaths")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut resolved: Vec<String> = Vec::new();
    for path in &paths {
        let hash = l.usage.repo_hash(path);
        let texts = l.rules.repo_texts(&hash);
        let ever = l.rules.repo_hashes().contains(&hash);
        if !ever {
            continue;
        }
        resolved.push(hash);
        let dir = Path::new(path);
        let facts = detect(dir);
        for kind in FileKind::ALL {
            let target = dir.join(kind.rel_path());
            let existing = fs::read_to_string(&target).ok();
            // With no rules left, only a file that still carries rules is touched.
            if texts.is_empty()
                && !existing
                    .as_deref()
                    .map(|e| !learned_rules_in(e).is_empty())
                    .unwrap_or(false)
            {
                continue;
            }
            let plan = plan_file_with(existing.as_deref(), kind, &facts, Some(&texts));
            if plan.action == Action::Conflict {
                conflicts.push(format!("{}: {}", kind.rel_path(), plan.reason));
            } else if plan.action.writes() && plan.lint.is_empty() {
                let ok = target
                    .parent()
                    .map(fs::create_dir_all)
                    .transpose()
                    .and_then(|_| fs::write(&target, &plan.final_content))
                    .is_ok();
                if ok {
                    written.push(format!("{} (repo)", kind.rel_path()));
                }
            }
        }
    }
    let unresolved: Vec<usize> = l
        .rules
        .approved()
        .filter(|r| r.scope == Scope::Repo)
        .filter_map(|r| r.repo.as_deref())
        .filter(|h| !resolved.iter().any(|x| x == h))
        .filter_map(|h| repo_number(l, h))
        .collect();
    json!({"written": written, "conflicts": conflicts, "notes": notes, "unresolvedRepos": unresolved})
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: u64 = 86_400_000;
    const HAND: &str = "# My own rules\n\nAlways answer in British English.\n";

    include!("../tests/support/scratch.rs");

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-learn-rpc-{}-{name}", std::process::id())),
        );
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn rec(
        d: &mut impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>>,
        day: u64,
        tool: &str,
        mode: &str,
        repo: &str,
        kind: &str,
    ) {
        let r = d(
            "learn/record",
            &json!({"tool": tool, "mode": mode, "repo": repo, "kind": kind, "outcome": "ok", "at": 1_000_000 * DAY / 1_000_000 + day * DAY + 5}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(r["recorded"], true);
    }

    #[test]
    fn nothing_is_written_without_approval_and_removal_sticks() {
        let dir = tmp("flow");
        let global = dir.join("prompts").join("jobs.instructions.md");
        fs::create_dir_all(global.parent().unwrap()).unwrap();
        fs::write(&global, HAND).unwrap();
        let repo = dir.join("repo-two");
        fs::create_dir_all(&repo).unwrap();
        fs::write(repo.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
        let repo_s = repo.to_string_lossy().to_string();

        let mut d = dispatch();
        d("learn/init", &json!({"storagePath": dir.to_string_lossy()}))
            .unwrap()
            .unwrap();
        for day in [0, 0, 1, 1, 2, 2] {
            rec(&mut d, day, "jobs_reviewDraft", "dev", &repo_s, "pr_review");
        }
        // Noise from other repos so there is a baseline.
        for (i, (tool, kind)) in [
            ("jobs_inbox", "inbox"),
            ("jobs_docsSearch", "docs_search"),
            ("jobs_planTicket", "ticket_plan"),
        ]
        .iter()
        .enumerate()
        {
            rec(&mut d, i as u64, tool, "dev", &format!("other-{i}"), kind);
        }
        let a = d("learn/analyze", &json!({})).unwrap().unwrap();
        assert_eq!(a["status"], "ready", "{a}");
        let props = a["proposals"].as_array().unwrap();
        assert_eq!(props.len(), 1, "{a}");
        let id = props[0]["id"].as_str().unwrap().to_string();
        assert!(props[0]["repoNumber"].is_number());

        let args = |approved: bool| json!({"ids": [id], "approved": approved, "globalFile": global.to_string_lossy(), "repoPaths": [repo_s]});

        // Analyzing wrote nothing; declining writes nothing.
        assert_eq!(fs::read_to_string(&global).unwrap(), HAND);
        let r = d("learn/approve", &args(false)).unwrap().unwrap();
        assert_eq!(r["added"], json!([]));
        assert_eq!(fs::read_to_string(&global).unwrap(), HAND);
        assert!(!repo.join("AGENTS.md").exists());
        let list = d("learn/list", &json!({})).unwrap().unwrap();
        assert_eq!(list["rules"], json!([]));

        // Approval writes the repo rule into the D4 block, and the global file is still byte-identical (a repo rule is not global).
        let r = d("learn/approve", &args(true)).unwrap().unwrap();
        assert_eq!(r["added"].as_array().unwrap().len(), 1, "{r}");
        let agents = fs::read_to_string(repo.join("AGENTS.md")).unwrap();
        assert!(agents.contains("## Learned preferences") && agents.contains("jobs_reviewDraft"));
        assert_eq!(fs::read_to_string(&global).unwrap(), HAND);

        // Edit, then remove: the rule leaves the file and never returns.
        let r = d("learn/edit", &json!({"id": id, "text": "In this repo, for PR reviews, always start with `jobs_reviewDraft`.", "repoPaths": [repo_s]})).unwrap().unwrap();
        assert!(r["sync"]["conflicts"].as_array().unwrap().is_empty(), "{r}");
        assert!(fs::read_to_string(repo.join("AGENTS.md"))
            .unwrap()
            .contains("always start"));
        d("learn/remove", &json!({"id": id, "repoPaths": [repo_s]}))
            .unwrap()
            .unwrap();
        for f in ["AGENTS.md", ".github/copilot-instructions.md"] {
            let t = fs::read_to_string(repo.join(f)).unwrap();
            assert!(
                !t.contains("jobs_reviewDraft") && !t.contains("Learned preferences"),
                "{f}"
            );
        }
        let a = d("learn/analyze", &json!({})).unwrap().unwrap();
        assert!(a["proposals"].as_array().unwrap().is_empty(), "{a}");
        assert!(d("learn/approve", &args(true)).unwrap().unwrap()["added"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(d("learn/remove", &json!({"id": id})).is_some());

        // Pausing stops recording.
        d("learn/pause", &json!({"paused": true})).unwrap().unwrap();
        let r = d(
            "learn/record",
            &json!({"tool": "jobs_inbox", "mode": "dev", "kind": "inbox"}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(r["recorded"], false);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn global_rule_is_appended_after_hand_content_and_removed_to_the_same_bytes() {
        let dir = tmp("global");
        let global = dir.join("jobs.instructions.md");
        fs::write(&global, HAND).unwrap();
        let mut d = dispatch();
        d("learn/init", &json!({"storagePath": dir.to_string_lossy()}))
            .unwrap()
            .unwrap();
        // A PO-mode habit across three repo contexts, plus noise.
        for (day, repo) in [
            (0, "a"),
            (1, "b"),
            (2, "c"),
            (3, "a"),
            (4, "b"),
            (5, "c"),
            (6, "a"),
        ] {
            rec(&mut d, day, "jobs_storyCheck", "po", repo, "story_check");
        }
        for (i, (tool, kind)) in [
            ("jobs_inbox", "inbox"),
            ("jobs_docsSearch", "docs_search"),
            ("jobs_planTicket", "ticket_plan"),
        ]
        .iter()
        .enumerate()
        {
            rec(&mut d, i as u64, tool, "dev", "z", kind);
        }
        let a = d("learn/analyze", &json!({})).unwrap().unwrap();
        let id = a["proposals"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(a["proposals"][0]["scope"], "mode");
        d(
            "learn/approve",
            &json!({"ids": [id], "approved": true, "globalFile": global.to_string_lossy()}),
        )
        .unwrap()
        .unwrap();
        let t = fs::read_to_string(&global).unwrap();
        assert!(t.starts_with(HAND) && t.contains("In PO mode, for story checks"));
        d(
            "learn/remove",
            &json!({"id": id, "globalFile": global.to_string_lossy()}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(fs::read_to_string(&global).unwrap(), HAND);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Item 5: one compaction decision, written the way the extension writes it (`learnPort.ts`).
    fn decide(
        d: &mut impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>>,
        tool: &str,
        mode: &str,
        outcome: &str,
        correction: Option<&str>,
        at: u64,
    ) {
        let mut p = json!({"tool": tool, "mode": mode, "repo": "/ws/r", "kind": "command", "outcome": outcome, "at": at});
        if let Some(c) = correction {
            p["correction"] = json!(c);
        }
        let r = d("learn/record", &p).unwrap().unwrap();
        assert_eq!(r["recorded"], true, "{tool} {outcome} {correction:?}");
    }

    fn tally(
        d: &mut impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>>,
        tool: &str,
        mode: Option<&str>,
        last: Option<u64>,
    ) -> Value {
        let mut p = json!({"tool": tool});
        if let Some(m) = mode {
            p["mode"] = json!(m);
        }
        if let Some(n) = last {
            p["last"] = json!(n);
        }
        d("learn/tally", &p).unwrap().unwrap()
    }

    #[test]
    fn tally_json_counts_and_orders_newest_first() {
        let r = tally_json(&[true, false, true, true, false], 3);
        assert_eq!(r["total"], 5);
        assert_eq!(r["accepted"], 3);
        assert_eq!(r["declined"], 2);
        assert_eq!(r["last"], json!(["declined", "accepted", "accepted"]));
        let all = tally_json(&[true, false], 10);
        assert_eq!(all["last"], json!(["declined", "accepted"]));
        let none = tally_json(&[], 10);
        assert_eq!(
            (none["total"].clone(), none["last"].clone()),
            (json!(0), json!([]))
        );
        assert_eq!(tally_json(&[true, true], 0)["last"], json!([]));
        assert_eq!(tally_json(&[false], 1)["declined"], 1);
    }

    #[test]
    fn tally_is_newest_first_and_only_an_uncorrected_ok_is_an_acceptance() {
        let dir = tmp("tally");
        let mut d = dispatch();
        d("learn/init", &json!({"storagePath": dir.to_string_lossy()}))
            .unwrap()
            .unwrap();
        let t = "jobs.compact_topic_shift";
        let at = 1_700_000_000_000u64;
        decide(&mut d, t, "dev", "ok", None, at);
        decide(&mut d, t, "dev", "declined", Some("rejected_draft"), at + 1);
        decide(&mut d, t, "dev", "ok", None, at + 2);
        // an auto compaction the person took back: ok with an undo correction is NOT an acceptance
        decide(&mut d, t, "dev", "ok", Some("undo"), at + 3);
        decide(&mut d, t, "dev", "ok", None, at + 4);
        let r = tally(&mut d, t, Some("dev"), None);
        assert_eq!(r["total"], 5);
        assert_eq!(r["accepted"], 3);
        assert_eq!(r["declined"], 2);
        assert_eq!(
            r["last"],
            json!(["accepted", "declined", "accepted", "declined", "accepted"]),
            "newest first"
        );
        // three accepts in a row is read off the first three
        decide(&mut d, t, "dev", "ok", None, at + 5);
        decide(&mut d, t, "dev", "ok", None, at + 6);
        let r = tally(&mut d, t, Some("dev"), Some(3));
        assert_eq!(r["last"], json!(["accepted", "accepted", "accepted"]));
        assert_eq!(r["total"], 7, "`last` limits the list, not the totals");
        // one decline ends the streak
        decide(&mut d, t, "dev", "declined", Some("rejected_draft"), at + 7);
        let r = tally(&mut d, t, Some("dev"), Some(3));
        assert_eq!(r["last"], json!(["declined", "accepted", "accepted"]));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tally_is_per_tool_and_per_mode_and_defaults_to_the_last_ten() {
        let dir = tmp("tally-scope");
        let mut d = dispatch();
        d("learn/init", &json!({"storagePath": dir.to_string_lossy()}))
            .unwrap()
            .unwrap();
        let at = 1_700_000_000_000u64;
        for i in 0..12 {
            decide(&mut d, "jobs.compact_near_cap", "dev", "ok", None, at + i);
        }
        decide(
            &mut d,
            "jobs.compact_near_cap",
            "po",
            "declined",
            Some("rejected_draft"),
            at + 20,
        );
        decide(
            &mut d,
            "jobs.compact_mode_switch",
            "dev",
            "ok",
            None,
            at + 21,
        );
        let dev = tally(&mut d, "jobs.compact_near_cap", Some("dev"), None);
        assert_eq!(dev["total"], 12);
        assert_eq!(
            dev["last"].as_array().unwrap().len(),
            10,
            "default is the newest 10"
        );
        let po = tally(&mut d, "jobs.compact_near_cap", Some("po"), None);
        assert_eq!(po["last"], json!(["declined"]));
        // no mode: every mode of that tool
        let any = tally(&mut d, "jobs.compact_near_cap", None, Some(1));
        assert_eq!(any["total"], 13);
        assert_eq!(any["last"], json!(["declined"]));
        let other = tally(&mut d, "jobs.compact_mode_switch", Some("dev"), None);
        assert_eq!(other["last"], json!(["accepted"]));
        let none = tally(&mut d, "jobs.compact_idle_return", Some("dev"), None);
        assert_eq!(none["total"], 0);
        assert_eq!(none["last"], json!([]));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tally_needs_init_and_paused_learning_records_nothing() {
        let mut d = dispatch();
        let err = d("learn/tally", &json!({"tool": "jobs.compact_near_cap"}))
            .unwrap()
            .unwrap_err();
        assert_eq!(err.code, NOT_INITIALIZED);
        let dir = tmp("tally-paused");
        d("learn/init", &json!({"storagePath": dir.to_string_lossy()}))
            .unwrap()
            .unwrap();
        d("learn/pause", &json!({"paused": true})).unwrap().unwrap();
        let r = d(
            "learn/record",
            &json!({"tool": "jobs.compact_near_cap", "mode": "dev", "kind": "command", "outcome": "ok"}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(r["recorded"], false);
        let t = tally(&mut d, "jobs.compact_near_cap", Some("dev"), None);
        assert_eq!(
            t["total"], 0,
            "nothing recorded while paused, so nothing can become automatic"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
