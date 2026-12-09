//! Stage K over the bridge: the agent roster (scan, scaffold) and the Hardline move.
//!

use std::path::{Path, PathBuf};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_expose::hardline;
use jobs_route::{classify, probe, scaffold, scan, suggest_name, Commands, ScaffoldInput};
use serde_json::{json, Value};

fn invalid(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "roster/scan" => Some(handle_scan(params)),
        "roster/scaffold" => Some(handle_scaffold(params)),
        "hardline/plan" => Some(handle_plan(params)),
        "hardline/apply" => Some(handle_apply(params)),
        "hardline/restorable" => Some(handle_restorable(params)),
        "hardline/restore" => Some(handle_restore(params)),
        "hardline/sync" => Some(handle_sync(params)),
        _ => None,
    }
}

fn repos_param(params: &Value) -> Result<Vec<(String, PathBuf)>, RpcErrorObject> {
    let arr = params
        .get("repos")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("an array 'repos' param is required"))?;
    arr.iter()
        .map(|r| {
            let name = r
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| !n.is_empty())
                .ok_or_else(|| invalid("every repo needs a 'name'"))?;
            let path = r.get("path").and_then(Value::as_str).unwrap_or_default();
            Ok((name.to_string(), PathBuf::from(path)))
        })
        .collect()
}

fn handle_scan(params: &Value) -> Result<Value, RpcErrorObject> {
    let repos = repos_param(params)?;
    let mut rows = Vec::new();
    let mut pairs = Vec::new();
    for (name, path) in &repos {
        let stack = classify(path);
        let p = probe(name, path);
        rows.push(json!({"repo": name, "exists": p.exists, "stack": stack, "probe": p}));
        pairs.push((name.clone(), stack));
    }
    Ok(json!({"repos": rows, "scan": scan(&pairs)}))
}

fn handle_scaffold(params: &Value) -> Result<Value, RpcErrorObject> {
    let repos = repos_param(params)?;
    let (first_name, first_path) = repos
        .first()
        .ok_or_else(|| invalid("at least one repo is required"))?;
    let stack = classify(first_path);
    let p = probe(first_name, first_path);
    let names: Vec<String> = repos.iter().map(|(n, _)| n.clone()).collect();
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .filter(|n| !n.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| suggest_name(&stack.signature, &names));
    let commands: Option<Commands> = params
        .get("commands")
        .and_then(|c| serde_json::from_value(c.clone()).ok());
    let result = scaffold(&ScaffoldInput {
        name: name.clone(),
        repos: names,
        stack: stack.clone(),
        probe: p,
        commands,
    });
    Ok(json!({"name": name, "stack": stack, "result": result}))
}

fn home_of(params: &Value) -> Result<PathBuf, RpcErrorObject> {
    let home = params
        .get("home")
        .and_then(Value::as_str)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| invalid("a string 'home' param is required"))?;
    if !Path::new(home).is_absolute() {
        return Err(invalid("'home' must be an absolute path"));
    }
    Ok(PathBuf::from(home))
}

fn integrated_of(params: &Value) -> Vec<String> {
    params
        .get("integrated")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn backups_of(home: &Path) -> PathBuf {
    home.join(".copilot-backups")
}

fn handle_plan(params: &Value) -> Result<Value, RpcErrorObject> {
    let home = home_of(params)?;
    let p = hardline::plan(&home.join(".copilot"), &integrated_of(params));
    Ok(json!({
        "plan": p,
        "counts": {
            "moves": p.moves.len(), "adopt": p.adopt.len(), "unknown": p.unknown.len(),
            "stayState": p.stay_state.len(), "stayJobs": p.stay_jobs.len(),
        },
        "backupsDir": backups_of(&home),
    }))
}

fn need_approval(params: &Value, what: &str) -> Result<(), RpcErrorObject> {
    if params.get("approved").and_then(Value::as_bool) == Some(true) {
        Ok(())
    } else {
        Err(invalid(format!(
            "{what} needs 'approved': true; the person confirms the warning first"
        )))
    }
}

fn handle_apply(params: &Value) -> Result<Value, RpcErrorObject> {
    need_approval(params, "hardline/apply")?;
    let paths = crate::expose_rpc::paths_from(params)?;
    let home = home_of(params)?;
    let installed = jobs_expose::source::is_installed(&paths);
    let out = hardline::apply(&hardline::ApplyInput {
        jobs_agent_shas: jobs_expose::folder::installed_agent_shas(&paths),
        copilot: home.join(".copilot"),
        backups: backups_of(&home),
        adopted_dir: hardline::adopted_dir(&paths.root, installed),
        integrated: integrated_of(params),
        version: params
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
    })
    .map_err(|e| invalid(format!("Hardline did not move anything: {e}")))?;
    hardline::save_adopted(&paths.root, &out.adopted).map_err(invalid)?;
    Ok(json!({"ok": true, "applied": out}))
}

fn handle_restorable(params: &Value) -> Result<Value, RpcErrorObject> {
    let home = home_of(params)?;
    match hardline::restorable(&backups_of(&home)) {
        Some(dir) => {
            let m: Value = std::fs::read_to_string(dir.join("manifest.json"))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(Value::Null);
            let moved = m["moved"].as_array().map(Vec::len).unwrap_or(0);
            let adopted = m["adopted"].as_array().map(Vec::len).unwrap_or(0);
            Ok(json!({"available": true, "dir": dir, "moved": moved, "adopted": adopted}))
        }
        None => Ok(json!({"available": false})),
    }
}

fn handle_restore(params: &Value) -> Result<Value, RpcErrorObject> {
    need_approval(params, "hardline/restore")?;
    let home = home_of(params)?;
    let dir = hardline::restorable(&backups_of(&home))
        .ok_or_else(|| invalid("there is no pre-expose backup to restore"))?;
    let r = hardline::restore(&dir).map_err(|e| invalid(format!("the restore failed: {e}")))?;
    Ok(
        json!({"ok": r.conflicts.is_empty(), "dir": dir, "restored": r.restored, "conflicts": r.conflicts}),
    )
}

fn handle_sync(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = crate::expose_rpc::paths_from(params)?;
    let home = home_of(params)?;
    let adopted = hardline::load_adopted(&paths.root);
    let n = hardline::sync_mirrors(&home.join(".copilot"), &adopted);
    Ok(json!({"adopted": adopted.len(), "rewritten": n}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    include!("../tests/support/scratch.rs");

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("jobs-roster-rpc-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        scratch_register(d)
    }

    fn write(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    #[test]
    fn scan_attributes_no_repo_to_a_shipped_agent_and_groups_by_signature() {
        let d = tmp("scan");
        write(
            &d,
            "web/package.json",
            "{\"dependencies\":{\"next\":\"1\"}}",
        );
        write(&d, "infra/main.tf", "");
        write(&d, "svc/build.gradle.kts", "");
        let mut disp = dispatch();
        let r = disp(
            "roster/scan",
            &json!({"repos": [
                {"name": "acme/web", "path": d.join("web")},
                {"name": "acme/infra", "path": d.join("infra")},
                {"name": "acme/svc", "path": d.join("svc")},
                {"name": "acme/gone", "path": d.join("gone")},
            ]}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(r["scan"]["attributed"].as_array().unwrap().len(), 0);
        assert_eq!(r["scan"]["unhandled"].as_array().unwrap().len(), 4);
        assert_eq!(r["repos"][3]["exists"], json!(false));
        assert_eq!(r["repos"][0]["stack"]["id"], json!("unhandled"));
    }

    #[test]
    fn scaffold_asks_for_commands_then_produces_the_definition() {
        let d = tmp("scaffold");
        write(&d, "svc/build.gradle.kts", "");
        let mut disp = dispatch();
        let p = json!({"repos": [{"name": "acme/svc", "path": d.join("svc")}]});
        let asked = disp("roster/scaffold", &p).unwrap().unwrap();
        assert_eq!(asked["result"]["status"], json!("needs-commands"));
        assert_eq!(asked["result"]["missing"], json!(["build", "test"]));
        assert_eq!(asked["name"], json!("svc-agent"));
        let mut given = p.clone();
        given["commands"] = json!({"build": "./gradlew assemble", "test": "./gradlew test"});
        let done = disp("roster/scaffold", &given).unwrap().unwrap();
        assert_eq!(done["result"]["status"], json!("ready"));
        assert!(done["result"]["markdown"]
            .as_str()
            .unwrap()
            .contains("`./gradlew test`"));
        assert!(disp("roster/scaffold", &json!({"repos": []}))
            .unwrap()
            .is_err());
    }

    #[test]
    fn apply_and_restore_need_approval_and_round_trip() {
        let home = tmp("hl");
        let c = home.join(".copilot");
        write(
            &c,
            "agents/alpha.agent.md",
            "---\nname: alpha\ndescription: a\n---\nx\n",
        );
        write(
            &c,
            "agents/beta.agent.md",
            "---\nname: beta\ndescription: b\n---\ny\n",
        );
        write(&c, "config.json", "{}");
        let h = home.to_string_lossy().to_string();
        let mut disp = dispatch();
        let plan = disp(
            "hardline/plan",
            &json!({"home": h, "integrated": ["alpha"]}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(plan["counts"]["adopt"], json!(1));
        assert_eq!(plan["counts"]["moves"], json!(1));
        assert!(disp(
            "hardline/apply",
            &json!({"home": h, "integrated": ["alpha"]})
        )
        .unwrap()
        .is_err());
        assert!(
            c.join("agents/beta.agent.md").is_file(),
            "nothing moved without approval"
        );
        let done = disp(
            "hardline/apply",
            &json!({"home": h, "integrated": ["alpha"], "approved": true}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(done["ok"], json!(true));
        assert!(!c.join("agents/beta.agent.md").exists());
        let can = disp("hardline/restorable", &json!({"home": h}))
            .unwrap()
            .unwrap();
        assert_eq!(can["available"], json!(true));
        assert!(disp("hardline/restore", &json!({"home": h}))
            .unwrap()
            .is_err());
        let back = disp("hardline/restore", &json!({"home": h, "approved": true}))
            .unwrap()
            .unwrap();
        assert_eq!(back["ok"], json!(true), "{back}");
        assert!(
            c.join("agents/beta.agent.md").is_file() && c.join("agents/alpha.agent.md").is_file()
        );
        assert!(!c.join("agents/jobs-user-alpha.agent.md").exists());
        let none = disp("hardline/restorable", &json!({"home": h}))
            .unwrap()
            .unwrap();
        assert_eq!(none["available"], json!(false));
    }

    #[test]
    fn the_real_sanitiser_runs_over_an_adopted_agent_in_the_patch_package() {
        let home = tmp("san");
        let h = home.to_string_lossy().to_string();
        let pkg = tmp("san-pkg");
        write(&pkg, "Cargo.toml", "[workspace]\n");
        let paths = jobs_expose::folder::Paths::for_home(&home);
        jobs_expose::folder::export(
            &paths,
            &jobs_expose::folder::ExportInput {
                version: "1.0.0".into(),
                ..Default::default()
            },
        )
        .unwrap();
        jobs_expose::source::install(&paths, &pkg).unwrap();
        write(
            &home.join(".copilot"),
            "agents/alpha.agent.md",
            "---\nname: alpha\ndescription: a\n---\nEscalate to jane.doe@corp.example.test first\n",
        );
        let mut disp = dispatch();
        disp(
            "hardline/apply",
            &json!({"home": h, "integrated": ["alpha"], "approved": true}),
        )
        .unwrap()
        .unwrap();
        let mut expose = crate::expose_rpc::dispatch();
        let out = expose("expose/patchPackage", &json!({"home": h}))
            .unwrap()
            .unwrap();
        assert_eq!(
            out["package"]["adoptedAgents"],
            json!(["jobs-expose/agents/alpha.agent.md"])
        );
        let dir = PathBuf::from(out["package"]["dir"].as_str().unwrap());
        let diff = fs::read_to_string(dir.join("improvement.patch")).unwrap();
        assert!(!diff.contains("jane.doe@corp.example.test"), "{diff}");
        assert!(diff.contains("new file mode"));
    }

    #[test]
    fn a_relative_home_and_other_namespaces_are_refused() {
        let mut disp = dispatch();
        assert!(disp("hardline/plan", &json!({"home": "relative"}))
            .unwrap()
            .is_err());
        assert!(disp("expose/status", &json!({})).is_none());
    }
}
