//! Check-runner infrastructure for `jobs verify` (milestone A1 groundwork,
//! wired to the real project checks — cargo fmt/clippy/test, TS typecheck/
//! build/test — at milestone M3).

use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone)]
pub struct Check {
    pub name: &'static str,
    pub program: &'static str,
    pub args: Vec<&'static str>,
    pub cwd: PathBuf,
}

#[derive(Debug, Clone)]
pub struct CheckResult {
    pub name: String,
    pub success: bool,
    pub output: String,
    /// True when the check was not run: a green stamp for this exact tree covered it (`output` says which).
    pub reused: bool,
}

/// The opt-in env var naming the machine's test data root (D: on the user's machine; never hard-coded).
pub const DATA_DIR_ENV: &str = "JOBS_DATA_DIR";

/// `$JOBS_DATA_DIR/tmp` when the variable is set and non-blank, otherwise `None` (behaviour exactly as before).
pub fn data_tmp_dir(data: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let data = data?;
    if data.to_string_lossy().trim().is_empty() {
        return None;
    }
    Some(PathBuf::from(data).join("tmp"))
}

/// Run one check to completion, capturing combined stdout/stderr. A check
/// that fails to spawn at all counts as a failure, not a panic.
pub fn run_check(check: &Check) -> CheckResult {
    let mut cmd = Command::new(check.program);
    cmd.args(&check.args).current_dir(&check.cwd);
    // Opt-in test data root: with JOBS_DATA_DIR set, the check's child process (never this one, never the machine)
    // gets its temp root under it. Unset: nothing changes.
    if let Some(tmp) = data_tmp_dir(std::env::var_os(DATA_DIR_ENV).as_deref()) {
        if std::fs::create_dir_all(&tmp).is_ok() {
            cmd.env("TMP", &tmp).env("TEMP", &tmp).env("TMPDIR", &tmp);
        }
    }
    let output = cmd.output();

    match output {
        Ok(out) => {
            let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
            combined.push_str(&String::from_utf8_lossy(&out.stderr));
            CheckResult {
                name: check.name.to_string(),
                success: out.status.success(),
                output: combined,
                reused: false,
            }
        }
        Err(err) => CheckResult {
            name: check.name.to_string(),
            success: false,
            output: format!("failed to spawn {}: {}", check.program, err),
            reused: false,
        },
    }
}

pub fn run_all(checks: &[Check]) -> Vec<CheckResult> {
    checks.iter().map(run_check).collect()
}

/// The checks a green `npm test` of the same tree already covers: the whole TypeScript suite, and the contracts replay, which is one of
/// its test files (`extension/src/contracts/contracts.test.ts`).
pub const STAMP_COVERED: [&str; 2] = ["ts test", "contracts replay"];

/// `Some("reused green npm test from <time>, hash <short> ...")` when `scripts/test-stamp.mjs` finds a stamp that is green and whose
/// content hash equals the current tree's; `None` for anything else (no stamp, corrupt, failed run, tree changed, node missing).
pub fn reusable_test_stamp(root: &Path) -> Option<String> {
    let out = Command::new("node")
        .args(["scripts/test-stamp.mjs", "check"])
        .current_dir(root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    text.starts_with("reused green npm test").then_some(text)
}

/// Like `run_all`, but with `reused` set the checks in `STAMP_COVERED` are not run: they pass with the stamp's message as their output.
pub fn run_all_reusing(checks: &[Check], reused: Option<&str>) -> Vec<CheckResult> {
    checks
        .iter()
        .map(|check| match reused {
            Some(message) if STAMP_COVERED.contains(&check.name) => CheckResult {
                name: check.name.to_string(),
                success: true,
                output: message.to_string(),
                reused: true,
            },
            _ => run_check(check),
        })
        .collect()
}

pub fn all_passed(results: &[CheckResult]) -> bool {
    results.iter().all(|r| r.success)
}

/// The build-time lint step (no-network lint + packaged-output scan). Runs
/// as a subprocess exactly like every other check here, via the dev-only
/// `jobs-lint` binary — never in-process inside jobs-core, and never via a
/// jobs-core subcommand, so jobs-core itself never needs to depend on
/// jobs-lint's lab-path list. See jobs-lint/src/lib.rs for why that split
/// matters.
pub fn lint_check(root: &Path) -> Check {
    Check {
        name: "jobs-lint (no-network lint + package scan)",
        program: "cargo",
        args: vec!["run", "--quiet", "-p", "jobs-lint"],
        cwd: root.to_path_buf(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exit_code_check(name: &'static str, code: u32) -> Check {
        if cfg!(windows) {
            Check {
                name,
                program: "cmd",
                args: vec!["/C", if code == 0 { "exit 0" } else { "exit 1" }],
                cwd: PathBuf::from("."),
            }
        } else {
            Check {
                name,
                program: "sh",
                args: vec!["-c", if code == 0 { "exit 0" } else { "exit 1" }],
                cwd: PathBuf::from("."),
            }
        }
    }

    #[test]
    fn data_tmp_dir_is_opt_in_and_lives_under_the_data_root() {
        assert_eq!(data_tmp_dir(None), None);
        assert_eq!(data_tmp_dir(Some(std::ffi::OsStr::new(""))), None);
        assert_eq!(data_tmp_dir(Some(std::ffi::OsStr::new("  "))), None);
        assert_eq!(
            data_tmp_dir(Some(std::ffi::OsStr::new("data"))),
            Some(PathBuf::from("data").join("tmp"))
        );
    }

    #[test]
    fn a_passing_check_reports_success() {
        let result = run_check(&exit_code_check("exit-zero", 0));
        assert!(result.success);
    }

    #[test]
    fn all_passed_is_false_if_any_check_fails() {
        let results = run_all(&[
            exit_code_check("exit-zero", 0),
            exit_code_check("exit-one", 1),
        ]);
        assert!(!all_passed(&results));
    }

    fn never_spawns(name: &'static str) -> Check {
        Check {
            name,
            program: "jobs-test-no-such-program-0f3a",
            args: vec![],
            cwd: PathBuf::from("."),
        }
    }

    #[test]
    fn a_green_stamp_skips_only_the_checks_it_covers() {
        let checks = vec![
            never_spawns("ts test"),
            never_spawns("contracts replay"),
            never_spawns("ts build"),
        ];
        let results = run_all_reusing(&checks, Some("reused green npm test from T, hash abc12345"));
        assert!(
            results[0].success && results[0].reused,
            "ts test is covered"
        );
        assert!(
            results[1].success && results[1].reused,
            "contracts replay is covered"
        );
        assert_eq!(
            results[0].output,
            "reused green npm test from T, hash abc12345"
        );
        assert!(
            !results[2].success && !results[2].reused,
            "ts build is not covered: it was run (and failed to spawn here)"
        );
    }

    #[test]
    fn without_a_stamp_every_check_runs() {
        let results = run_all_reusing(&[never_spawns("ts test")], None);
        assert!(!results[0].success, "no stamp: the check is really run");
        assert!(!results[0].reused);
    }

    #[test]
    fn no_stamp_script_means_no_reuse() {
        assert_eq!(
            reusable_test_stamp(&PathBuf::from("definitely/not/a/workspace")),
            None
        );
    }

    #[test]
    fn lint_check_invokes_jobs_lint() {
        let check = lint_check(&PathBuf::from("/workspace"));
        assert_eq!(check.program, "cargo");
        assert_eq!(check.args, vec!["run", "--quiet", "-p", "jobs-lint"]);
        assert_eq!(check.cwd, PathBuf::from("/workspace"));
    }
}
