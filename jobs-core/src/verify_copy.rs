//! `jobs verify` must not run from the binary its own `cargo test` step has to relink. `cargo run -p jobs-core -- verify` starts
//! `target/debug/jobs-core.exe`; the test step then rebuilds that very file, and Windows refuses ("failed to remove file") while a
//! process runs from it, which then fails every step after it. So when `verify` finds itself in a cargo target folder (`debug` or
//! `release`), it copies itself to `<target>/verify-copy/` and runs the checks from the copy. The copy finds the workspace through
//! `JOBS_VERIFY_ROOT` (the parent walked up from its own path first, so the variable only matters for a target folder outside the
//! workspace). The first process stays alive to wait for the copy, so on Windows it also moves its own file aside (a running exe can
//! be renamed, not deleted), which frees the original name for cargo; the leftover `jobs-core.replaced-<pid>` is removed by the next run.
//! macOS and Linux can replace a running binary, so only the copy is needed there.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

/// Set for the process that runs from the copy: the workspace root found by the first process.
pub const ROOT_ENV: &str = "JOBS_VERIFY_ROOT";
/// Test hook: `verify` prints where it would run its checks (`READY`, then the path) and stops. `hold` also waits for a line on stdin.
pub const DRY_ENV: &str = "JOBS_VERIFY_DRY";

/// True when `exe` sits in a cargo target folder (`.../target/debug`, `.../target/release`, `.../target/<triple>/debug`).
pub fn runs_from_cargo_target(exe: &Path) -> bool {
    exe.parent()
        .and_then(Path::file_name)
        .and_then(|n| n.to_str())
        .is_some_and(|n| n == "debug" || n == "release")
}

fn copy_dir(exe: &Path) -> Option<PathBuf> {
    Some(exe.parent()?.parent()?.join("verify-copy"))
}

/// Remove what an earlier run left behind. Anything still running refuses to go, and stays for the next run.
fn clean_leftovers(exe: &Path) {
    let folders = [copy_dir(exe), exe.parent().map(Path::to_path_buf)];
    for dir in folders.into_iter().flatten() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let stale_copy = dir.ends_with("verify-copy") && name.starts_with("jobs-core");
            if stale_copy || name.starts_with("jobs-core.replaced-") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// Copy `exe` into `<target>/verify-copy/` and, on Windows, move `exe` out of the way. Returns the copy.
pub fn relocate(exe: &Path) -> io::Result<PathBuf> {
    let dir = copy_dir(exe)
        .ok_or_else(|| io::Error::other("the executable has no target folder above it"))?;
    clean_leftovers(exe);
    fs::create_dir_all(&dir)?;
    let pid = std::process::id();
    let name = format!("jobs-core-{pid}{}", std::env::consts::EXE_SUFFIX);
    let copy = dir.join(name);
    fs::copy(exe, &copy)?;
    if cfg!(windows) {
        let aside = exe.with_file_name(format!("jobs-core.replaced-{pid}"));
        if let Err(e) = fs::rename(exe, &aside) {
            eprintln!("jobs verify: could not move {} aside ({e}); the cargo test step may be unable to relink it", exe.display());
        }
    }
    Ok(copy)
}

/// Run `verify` again from `copy`, with the same arguments and the same terminal, and report its exit code as ours.
pub fn rerun_from(copy: &Path, root: &Path, args: &[String]) -> ExitCode {
    let status = Command::new(copy)
        .args(args)
        .env(ROOT_ENV, root)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status();
    let _ = fs::remove_file(copy);
    match status {
        Ok(s) => s
            .code()
            .map_or(ExitCode::FAILURE, |c| ExitCode::from(c.clamp(0, 255) as u8)),
        Err(e) => {
            eprintln!(
                "jobs verify: could not start the copy {}: {e}",
                copy.display()
            );
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_binary_in_a_cargo_target_folder_is_copied() {
        assert!(runs_from_cargo_target(Path::new(
            "/w/target/debug/jobs-core"
        )));
        assert!(runs_from_cargo_target(Path::new(
            "/w/target/release/jobs-core.exe"
        )));
        assert!(runs_from_cargo_target(Path::new(
            "/w/target/x86_64-pc-windows-msvc/debug/jobs-core.exe"
        )));
        assert!(!runs_from_cargo_target(Path::new(
            "/w/target/verify-copy/jobs-core-1"
        )));
        assert!(!runs_from_cargo_target(Path::new(
            "/w/extension/bin/jobs-core"
        )));
    }

    #[test]
    fn the_copy_lives_beside_debug_and_release() {
        assert_eq!(
            copy_dir(Path::new("/w/target/debug/jobs-core")),
            Some(PathBuf::from("/w/target/verify-copy"))
        );
    }
}
