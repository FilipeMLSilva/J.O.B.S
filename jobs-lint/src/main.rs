//! `jobs-lint` CLI: runs the full build-time lint (no-network lint +
//! package scan) once and reports pass/fail. Dev-only — never bundled into
//! the VSIX. `jobs verify` (`jobs-core/src/verify.rs`) and
//! `scripts/package.mjs` both shell out to this binary as their own
//! subprocess step, the same way they shell out to `cargo fmt`/`cargo
//! clippy`.

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

/// Walk up from the running executable looking for the workspace's
/// Cargo.toml. Deliberately *not* `env!("CARGO_MANIFEST_DIR")`, which bakes
/// this lab's absolute build path into the binary as a compile-time string
/// literal (see jobs-core/src/main.rs's workspace_root() for the same
/// reasoning) — moot for jobs-lint specifically, since it's never bundled,
/// but there's no reason to reintroduce a baked-in lab path anywhere, and a
/// runtime filesystem walk works identically for `cargo run` and a real
/// release build.
fn workspace_root() -> PathBuf {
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
            // A target dir outside the workspace (CARGO_TARGET_DIR): fall back to this crate's
            // manifest dir's parent, the same fallback jobs-core's workspace_root() uses.
            None => {
                let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
                match manifest.parent() {
                    Some(root) if root.join("Cargo.toml").is_file() => return root.to_path_buf(),
                    _ => panic!(
                        "could not find the JOBS workspace root (Cargo.toml) above {}",
                        exe.display()
                    ),
                }
            }
        }
    }
}

/// `jobs-lint --scan-dir <folder>`: package-scan a hand-over folder (every
/// file, plus the inside of every .vsix) instead of linting the workspace.
fn scan_dir_report(dir: &std::path::Path) -> jobs_lint::GuardReport {
    let mut violations = jobs_lint::package_scan::scan_directory(dir);
    violations.extend(jobs_lint::package_scan::scan_packaged_output(dir));
    jobs_lint::GuardReport { violations }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    let report = if args.get(1).map(String::as_str) == Some("--scan-dir") {
        let Some(dir) = args.get(2) else {
            eprintln!("usage: jobs-lint --scan-dir <folder>");
            return ExitCode::FAILURE;
        };
        scan_dir_report(&PathBuf::from(dir))
    } else {
        jobs_lint::run_guard(&workspace_root())
    };
    print!("{}", jobs_lint::format_report(&report));
    if report.passed() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
