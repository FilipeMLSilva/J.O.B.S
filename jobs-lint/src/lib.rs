//! jobs-lint: the dev-only build-time safety linter for J.O.B.S. Never
//! bundled into the shipped extension — `jobs verify`
//! (`jobs-core/src/verify.rs`) and `scripts/package.mjs` both run it as a
//! separate `cargo run -p jobs-lint` subprocess, exactly the way they run
//! `cargo fmt`/`cargo clippy`, so none of its detection data ever gets
//! statically linked into `jobs-core`, the binary that actually ships
//! inside the VSIX.
//!
//! This split exists because the previous shape didn't have it: a single
//! `jobs-guard` crate carried both the lab-path list and the package scan,
//! *and* `jobs-core` statically linked it (for the `jobs-core guard`
//! subcommand `jobs verify` shelled out to). That put jobs-guard's own
//! detection-pattern strings — `"C:\Example Lab"`, `"The user
//! Silva"`, `".claude"`, plus a bare-prefix secret table — into jobs-core's
//! own rodata, which is why the packaged jobs-core binary failed its own
//! package scan (18-19 hits, every one of them attributable to those two
//! constant tables, confirmed by inspecting the exact byte offsets). See
//! README.md's Guard section and this workspace's root Cargo.toml comment
//! for the full history.
//!
//! Now: the lab-path list and the packaged-output walk live only here, in
//! jobs-lint, which `jobs-core` never depends on and which is never
//! bundled. The one thing this crate still needs from `jobs-guard` is its
//! full-token-shape secret rules (`jobs_guard::secrets`) — reused rather
//! than duplicated, since the package scan and the future B1 runtime scan
//! should never drift onto two different definitions of "looks like a
//! secret".
//!
//! Two independent checks, both pure and dependency-light:
//! - [`network_lint`]: source-level no-network lint over the TypeScript
//!   extension and every Rust crate's `src/**`, plus a dependency scan of
//!   every `Cargo.toml` in the workspace. The one thing the shell is
//!   allowed to reach outward with is `vscode.lm` — the editor's own model
//!   API, not raw network — which is why it never appears in any banned
//!   list.
//! - [`package_scan`]: scans the packaged output (`extension/dist/`, and
//!   any `.vsix` found) for lab-identifying paths and probable secrets.
//!
//! Both report [`Violation`]s. `main.rs` runs both and exits non-zero on
//! the first violation found.

pub mod network_lint;
pub mod package_scan;

mod fs_walk;
mod text_scan;

use std::path::{Path, PathBuf};

/// One thing the lint is unwilling to let through the build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Violation {
    /// File the violation was found in (relative to the workspace root when
    /// the scan that found it had one; a `<vsix path>!<entry name>` label for
    /// something found inside a packaged `.vsix`).
    pub file: PathBuf,
    /// 1-based line number.
    pub line: usize,
    /// Which check raised it: `"no-network"` or `"package-scan"`.
    pub check: &'static str,
    /// Human-readable detail, e.g. "imports banned module 'http'".
    pub detail: String,
}

/// Every violation found across every check, in the order the checks ran
/// (no-network, then package-scan) and, within a check, the order its scan
/// visited files.
#[derive(Debug, Clone, Default)]
pub struct GuardReport {
    pub violations: Vec<Violation>,
}

impl GuardReport {
    pub fn passed(&self) -> bool {
        self.violations.is_empty()
    }
}

/// Run every lint check against a workspace rooted at `root`.
pub fn run_guard(root: &Path) -> GuardReport {
    let mut violations = Vec::new();
    violations.extend(network_lint::lint_workspace(root));
    violations.extend(package_scan::scan_packaged_output(root));
    GuardReport { violations }
}

/// Render a report the way the `jobs-lint` binary prints it: one line per
/// violation, then a one-line summary.
pub fn format_report(report: &GuardReport) -> String {
    let mut out = String::new();
    for v in &report.violations {
        out.push_str(&format!(
            "[FAIL] {}: {}:{}: {}\n",
            v.check,
            v.file.display(),
            v.line,
            v.detail
        ));
    }
    if report.passed() {
        out.push_str("[PASS] jobs-lint: 0 violations\n");
    } else {
        out.push_str(&format!(
            "[FAIL] jobs-lint: {} violation(s) found\n",
            report.violations.len()
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_report_passes() {
        let report = GuardReport::default();
        assert!(report.passed());
        assert_eq!(format_report(&report), "[PASS] jobs-lint: 0 violations\n");
    }

    #[test]
    fn report_with_violations_fails_and_lists_each_one() {
        let report = GuardReport {
            violations: vec![Violation {
                file: PathBuf::from("extension/src/bad.ts"),
                line: 3,
                check: "no-network",
                detail: "imports banned module 'http'".to_string(),
            }],
        };
        assert!(!report.passed());
        let rendered = format_report(&report);
        assert!(rendered.contains("extension/src/bad.ts:3"));
        assert!(rendered.contains("1 violation(s) found"));
    }
}
