// A tiny launcher: `copilot.exe` / `gh.exe` run the matching `<name>.mjs` stand-in next to them under node.
// Node's execFile/spawn cannot start a `.cmd` shim and real `gh` is `gh.exe`, so on Windows the stand-ins must be
// real executables. The runner compiles this once into sandbox/bin (cached by a hash of this file).
use std::process::{exit, Command};

fn main() {
    let exe = std::env::current_exe().expect("current_exe");
    let stem = exe.file_stem().expect("stem").to_string_lossy().to_string();
    let script = exe.with_file_name(format!("{}.mjs", stem));
    let node = std::env::var("JOBS_SANDBOX_NODE").unwrap_or_else(|_| "node".to_string());
    match Command::new(node).arg(script).args(std::env::args().skip(1)).status() {
        Ok(s) => exit(s.code().unwrap_or(1)),
        Err(e) => {
            eprintln!("sandbox launcher: cannot run node: {}", e);
            exit(127);
        }
    }
}
