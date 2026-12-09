use std::env;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use jobs_core::verify::{all_passed, lint_check, reusable_test_stamp, run_all_reusing, Check};

mod adhoc_rpc;
mod agents_rpc;
mod agentsmd_rpc;
mod audit_rpc;
mod automation_rpc;
mod briefing_rpc;
mod budget_rpc;
mod context_rpc;
mod control_rpc;
mod decision_rpc;
mod devagent_rpc;
mod docs_rpc;
#[cfg(test)]
mod expose_overrides_tests;
mod expose_rpc;
mod health_rpc;
mod inbox_diff;
mod inbox_rpc;
mod incident_rpc;
mod learn_rpc;
mod live_rpc;
mod mode_rpc;
mod models_rpc;
mod plan_rpc;
mod po_rpc;
mod record_rpc;
mod research_frame;
mod research_rpc;
mod review_rpc;
mod rlcd_rpc;
mod roster_rpc;
mod route_rpc;
mod serve;
mod standup_rpc;
mod trace_rpc;
mod tunables_rpc;
mod viewers_rpc;
mod wizard_rpc;

fn workspace_root() -> PathBuf {
    // Walk up from the running executable looking for the workspace's
    // Cargo.toml, mirroring extension/src/sidecarCommand.ts's
    // findWorkspaceRoot(). Deliberately *not* `env!("CARGO_MANIFEST_DIR")`
    // (the previous implementation): that macro bakes this lab's absolute
    // build path into the binary as a compile-time string literal — found
    // failing jobs-lint's own package scan (A4) — and unlike a
    // `file!()`-derived path, `--remap-path-prefix` cannot rewrite an env!()
    // value, since it isn't compiler path metadata. A runtime filesystem
    // walk needs no compiled-in path at all, works identically for `cargo
    // run` (exe under target/debug) and a real release build, and is a
    // pure improvement with no behavior change for either.
    // The copy `jobs verify` runs from (verify_copy.rs) is told where the workspace is.
    if let Some(root) = env::var_os(jobs_core::verify_copy::ROOT_ENV) {
        return PathBuf::from(root);
    }
    let exe = env::current_exe().expect("current_exe() is available");
    let mut dir = exe
        .parent()
        .expect("the running executable has a parent directory")
        .to_path_buf();
    loop {
        if dir.join("Cargo.toml").is_file() {
            return dir;
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            // A target folder outside the workspace (CARGO_TARGET_DIR): `cargo run` tells the program where its crate is, at run time.
            None => match env::var_os("CARGO_MANIFEST_DIR")
                .and_then(|m| PathBuf::from(m).parent().map(Path::to_path_buf))
            {
                Some(root) if root.join("Cargo.toml").is_file() => return root,
                _ => panic!(
                    "could not find the JOBS workspace root (Cargo.toml) above {}",
                    exe.display()
                ),
            },
        }
    }
}

fn checks(root: &Path) -> Vec<Check> {
    let extension_dir = root.join("extension");
    let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };

    vec![
        Check {
            name: "cargo fmt --check",
            program: "cargo",
            args: vec!["fmt", "--check"],
            cwd: root.to_path_buf(),
        },
        Check {
            name: "cargo clippy -D warnings",
            program: "cargo",
            args: vec![
                "clippy",
                "--workspace",
                "--all-targets",
                "--",
                "-D",
                "warnings",
            ],
            cwd: root.to_path_buf(),
        },
        Check {
            name: "cargo test --workspace",
            program: "cargo",
            args: vec!["test", "--workspace"],
            cwd: root.to_path_buf(),
        },
        // Build-time lint (no-network lint + package scan), run as its own
        // subprocess step like everything above — the dev-only jobs-lint
        // binary, never jobs-core itself.
        lint_check(root),
        Check {
            name: "ts typecheck",
            program: npm,
            args: vec!["run", "typecheck"],
            cwd: extension_dir.clone(),
        },
        Check {
            name: "ts build",
            program: npm,
            args: vec!["run", "build"],
            cwd: extension_dir.clone(),
        },
        Check {
            name: "ts test",
            program: npm,
            args: vec!["test"],
            cwd: extension_dir.clone(),
        },
        // The recorded contracts (contracts/*.jsonl) replayed through the real clients; a deliberately
        // wrong client must fail against them. Also part of `ts test`, named here so a break is attributed.
        Check {
            name: "contracts replay",
            program: npm,
            args: vec!["run", "test:contracts"],
            cwd: extension_dir,
        },
        // The integration sandbox. The stand-ins' own tests first (they must refuse and journal what
        // the field conditions say), then the scenarios through the REAL headless CLI and sidecar. `--fast`
        // skips the scenarios marked slow (cold-connector waits); `node sandbox/run.mjs --all` runs them all.
        // A red scenario is a finding about J.O.B.S, never a reason to weaken its expect.json.
        Check {
            name: "sandbox stand-ins self-test",
            program: "node",
            args: vec![
                "--test",
                "sandbox/standins.test.mjs",
                "sandbox/runner.test.mjs",
            ],
            cwd: root.to_path_buf(),
        },
        Check {
            name: "sandbox scenarios (integration, --fast)",
            program: "node",
            args: vec!["sandbox/run.mjs", "--fast"],
            cwd: root.to_path_buf(),
        },
    ]
}

fn run_verify(args: &[String]) -> ExitCode {
    let root = workspace_root();
    // Never run the checks from the file the test step must relink (see verify_copy.rs).
    if let Ok(exe) = env::current_exe() {
        if jobs_core::verify_copy::runs_from_cargo_target(&exe) {
            match jobs_core::verify_copy::relocate(&exe) {
                Ok(copy) => return jobs_core::verify_copy::rerun_from(&copy, &root, args),
                Err(e) => eprintln!("jobs verify: could not copy itself, running in place: {e}"),
            }
        }
    }
    if let Some(mode) = env::var_os(jobs_core::verify_copy::DRY_ENV) {
        return dry_verify(&mode);
    }
    // `verify --fresh` always runs every check. Without it, a green `npm test` of this exact tree (scripts/test-stamp.mjs) is reused
    // for `ts test` and `contracts replay` instead of running the whole TypeScript suite a second time. The RELEASE gate is
    // `verify --fresh` (TESTING.md).
    let fresh = args.iter().any(|a| a == "--fresh");
    let reused = if fresh {
        None
    } else {
        reusable_test_stamp(&root)
    };
    let results = run_all_reusing(&checks(&root), reused.as_deref());

    for result in &results {
        let mark = if result.success { "PASS" } else { "FAIL" };
        println!("[{mark}] {}", result.name);
        if result.reused {
            println!("  {}", result.output);
        } else if !result.success {
            println!("{}", result.output);
        }
    }

    if all_passed(&results) {
        println!("jobs verify: all checks passed");
        ExitCode::SUCCESS
    } else {
        println!("jobs verify: one or more checks failed");
        ExitCode::FAILURE
    }
}

/// `JOBS_VERIFY_DRY`: say where `verify` runs from and stop (`hold`: wait for a line on stdin first). Used by the self-copy test.
fn dry_verify(mode: &std::ffi::OsStr) -> ExitCode {
    let exe = env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    println!("READY {exe}");
    if mode == "hold" {
        let mut line = String::new();
        let _ = std::io::stdin().read_line(&mut line);
    }
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match jobs_core::parse_command(&args) {
        jobs_core::Command::Verify => run_verify(&args),
        jobs_core::Command::Serve => serve::run(),
        jobs_core::Command::Mutation(rest) => jobs_core::mutation::run(&workspace_root(), &rest),
        jobs_core::Command::Unknown(cmd) => {
            eprintln!(
                "jobs-core: unknown command '{}'. Try: verify, serve, mutation",
                cmd
            );
            ExitCode::FAILURE
        }
    }
}
