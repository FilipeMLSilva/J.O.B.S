//! The two J.O.B.S custom agents (**J.O.B.S Dev** and **J.O.B.S PO**) as files in `~/.copilot/agents`,
//! installed from the setup wizard after one approval. Since 2.0.0 the same agents ship with the extension
//! and Expose Mechanism no longer writes these files, so this is an opt-in for a person who wants them as
//! files (the Copilot CLI reads that folder too); installing them in VS Code as well lists them twice.
//!
//! Nothing is rendered here. The agent text is the Dev and PO agent of `jobs-expose`'s own exporter:
//! the exporter runs once into a scratch folder, and the two exposed agent files are read back.
//!
//! - `agents/preview` -- `{home}` -> `{dir, agents: [{name, file, path, status}]}`, where
//!   `status` is `new`, `current` or `differs`. Writes nothing.
//! - `agents/install` -- `{home, approved: true}` -> `{dir, written, unchanged, backups}`.
//!   Refuses unless `approved` is `true`. A file that exists and differs is copied to
//!   `<file>.<UTC stamp>.bak` first, so nothing the person edited is lost.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_expose::folder::{self, ExportInput, Paths};
use serde_json::{json, Value};

/// The file names Copilot's agent menu reads, in the order they are offered, with the exposed agent each is written from.
const AGENT_FILES: &[(&str, &str, &str)] = &[
    ("J.O.B.S Dev", "jobs-dev.agent.md", "agents/dev.agent.md"),
    ("J.O.B.S PO", "jobs-po.agent.md", "agents/po.agent.md"),
];

fn invalid(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "agents/preview" => Some(handle_preview(params)),
        "agents/install" => Some(handle_install(params)),
        _ => None,
    }
}

/// `{home}` -> `~/.copilot/agents`. `home` must be absolute: the extension resolves it with
/// `os.homedir()`, which is right on Windows and macOS.
fn agents_dir(params: &Value) -> Result<PathBuf, RpcErrorObject> {
    let home = params
        .get("home")
        .and_then(Value::as_str)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| invalid("a string 'home' param is required"))?;
    let home = Path::new(home);
    if !home.is_absolute() {
        return Err(invalid("'home' must be an absolute path"));
    }
    Ok(Paths::for_home(home).agents_dir)
}

/// The agent files as `(display name, file name, text)`, exactly as the exposed-folder exporter writes them.
fn render_agents() -> Result<Vec<(&'static str, &'static str, String)>, String> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let scratch = std::env::temp_dir().join(format!("jobs-agents-{}-{nanos}", std::process::id()));
    let paths = Paths {
        root: scratch.join("jobs"),
        agents_dir: scratch.join("agents"),
        backups_dir: scratch.join("backups"),
    };
    let result = folder::export(
        &paths,
        &ExportInput {
            version: env!("CARGO_PKG_VERSION").to_string(),
            ..ExportInput::default()
        },
    )
    .map_err(|e| format!("could not render the agent files: {e}"))
    .and_then(|_| {
        AGENT_FILES
            .iter()
            .map(|(name, file, rel)| {
                fs::read_to_string(paths.root.join(rel))
                    .map(|text| (*name, *file, text))
                    .map_err(|e| format!("the exporter did not produce {rel}: {e}"))
            })
            .collect()
    });
    let _ = fs::remove_dir_all(&scratch);
    result
}

fn status_of(dest: &Path, text: &str) -> &'static str {
    match fs::read_to_string(dest) {
        Err(_) => "new",
        Ok(existing) if existing == text => "current",
        Ok(_) => "differs",
    }
}

fn handle_preview(params: &Value) -> Result<Value, RpcErrorObject> {
    let dir = agents_dir(params)?;
    let agents = render_agents().map_err(invalid)?;
    let list: Vec<Value> = agents
        .iter()
        .map(|(name, file, text)| {
            let path = dir.join(file);
            json!({"name": name, "file": file, "path": path, "status": status_of(&path, text)})
        })
        .collect();
    Ok(json!({"dir": dir, "agents": list}))
}

fn handle_install(params: &Value) -> Result<Value, RpcErrorObject> {
    if params.get("approved").and_then(Value::as_bool) != Some(true) {
        return Err(invalid(
            "agents/install needs 'approved': true; the person approves the install first",
        ));
    }
    let dir = agents_dir(params)?;
    let agents = render_agents().map_err(invalid)?;
    let stamp = folder::utc_stamp(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    );
    let (mut written, mut unchanged, mut backups) = (Vec::new(), Vec::new(), Vec::new());
    for (_, file, text) in &agents {
        let dest = dir.join(file);
        match status_of(&dest, text) {
            "current" => {
                unchanged.push(json!(file));
                continue;
            }
            "differs" => {
                let bak = dir.join(format!("{file}.{stamp}.bak"));
                fs::copy(&dest, &bak)
                    .map_err(|e| invalid(format!("cannot back up {}: {e}", dest.display())))?;
                backups.push(json!(bak));
            }
            _ => {}
        }
        fs::create_dir_all(&dir)
            .map_err(|e| invalid(format!("cannot create {}: {e}", dir.display())))?;
        fs::write(&dest, text)
            .map_err(|e| invalid(format!("cannot write {}: {e}", dest.display())))?;
        written.push(json!(file));
    }
    Ok(json!({"dir": dir, "written": written, "unchanged": unchanged, "backups": backups}))
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn tmp(name: &str) -> PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-agents-rpc-{}-{name}", std::process::id())),
        );
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn statuses(v: &Value) -> Vec<String> {
        v["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["status"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn preview_writes_nothing_and_names_both_agents() {
        let home = tmp("preview");
        let mut d = dispatch();
        let v = d("agents/preview", &json!({"home": home}))
            .unwrap()
            .unwrap();
        assert_eq!(statuses(&v), ["new", "new"]);
        let names: Vec<_> = v["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["J.O.B.S Dev", "J.O.B.S PO"]);
        assert!(!home.join(".copilot").exists(), "a preview touches nothing");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn install_needs_the_approval_flag_and_an_absolute_home() {
        let home = tmp("approval");
        let mut d = dispatch();
        assert!(d("agents/install", &json!({"home": home}))
            .unwrap()
            .is_err());
        assert!(
            d("agents/install", &json!({"home": home, "approved": false}))
                .unwrap()
                .is_err()
        );
        assert!(
            !home.join(".copilot").exists(),
            "nothing is written without the approval"
        );
        assert!(d("agents/preview", &json!({"home": "relative/dir"}))
            .unwrap()
            .is_err());
        assert!(d("agents/preview", &json!({})).unwrap().is_err());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn install_writes_the_same_files_the_exposed_exporter_writes() {
        let home = tmp("same");
        let mut d = dispatch();
        let v = d("agents/install", &json!({"home": home, "approved": true}))
            .unwrap()
            .unwrap();
        assert_eq!(
            v["written"],
            json!(["jobs-dev.agent.md", "jobs-po.agent.md"])
        );
        // The reference: Expose Mechanism into a different home.
        let other = tmp("same-expose");
        let paths = Paths::for_home(&other);
        folder::export(
            &paths,
            &ExportInput {
                version: "0.0.0".into(),
                ..ExportInput::default()
            },
        )
        .unwrap();
        // The reference is the exposed agent file the exporter writes (Expose itself no longer copies it to ~/.copilot/agents).
        for (_, file, rel) in AGENT_FILES {
            let ours = fs::read_to_string(home.join(".copilot/agents").join(file)).unwrap();
            let theirs = fs::read_to_string(paths.root.join(rel)).unwrap();
            assert_eq!(ours, theirs, "{file}");
            assert!(
                ours.starts_with("---\n") || ours.starts_with("---\r\n"),
                "{file} has front matter"
            );
            assert!(ours.contains("name: J.O.B.S"), "{file} is named");
        }
        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&other);
    }

    #[test]
    fn a_second_install_is_a_no_op_and_an_edited_file_is_backed_up_first() {
        let home = tmp("again");
        let mut d = dispatch();
        d("agents/install", &json!({"home": home, "approved": true}))
            .unwrap()
            .unwrap();
        let again = d("agents/install", &json!({"home": home, "approved": true}))
            .unwrap()
            .unwrap();
        assert_eq!(again["written"], json!([]));
        assert_eq!(again["unchanged"].as_array().unwrap().len(), 2);
        let dev = home.join(".copilot/agents/jobs-dev.agent.md");
        fs::write(&dev, "my own edit").unwrap();
        let p = d("agents/preview", &json!({"home": home}))
            .unwrap()
            .unwrap();
        assert_eq!(statuses(&p), ["differs", "current"]);
        let v = d("agents/install", &json!({"home": home, "approved": true}))
            .unwrap()
            .unwrap();
        assert_eq!(v["written"], json!(["jobs-dev.agent.md"]));
        let bak = PathBuf::from(v["backups"][0].as_str().unwrap());
        assert_eq!(fs::read_to_string(bak).unwrap(), "my own edit");
        assert_eq!(
            statuses(
                &d("agents/preview", &json!({"home": home}))
                    .unwrap()
                    .unwrap()
            ),
            ["current", "current"]
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn other_methods_are_not_ours() {
        assert!(dispatch()("expose/status", &json!({})).is_none());
    }
}
