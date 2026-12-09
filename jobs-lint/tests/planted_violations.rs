//! Three planted violations, each of which must independently fail its
//! scan, plus a check that the lint passes clean on the real workspace tree
//! (the fixtures live in `guard-fixtures/`, outside every path the real
//! scans walk, so they can't contaminate that result).

use std::path::PathBuf;

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("jobs-lint has a parent directory")
        .to_path_buf()
}

/// guard-fixtures is left out of the shipped source copy by design (SOURCE-NOTES.md): there these tests say so and do nothing;
/// in the lab they run in full.
fn skip_without_fixtures() -> bool {
    let root = fixtures_root();
    if root.exists() {
        return false;
    }
    eprintln!(
        "skipped: {} is not in this source copy (guard-fixtures is left out by design)",
        root.display()
    );
    true
}

fn fixtures_root() -> PathBuf {
    workspace_root().join("guard-fixtures")
}

#[test]
fn planted_ts_network_import_fails() {
    if skip_without_fixtures() {
        return;
    }
    let file = fixtures_root()
        .join("ts-network-violation")
        .join("example.ts");
    let source = std::fs::read_to_string(&file).expect("fixture should exist");
    let violations = jobs_lint::network_lint::scan_ts_source(&file, &source);
    assert!(
        !violations.is_empty(),
        "expected the planted TS network import ({}) to be flagged",
        file.display()
    );
}

#[test]
fn planted_rust_reqwest_dependency_fails() {
    if skip_without_fixtures() {
        return;
    }
    let file = fixtures_root()
        .join("rust-network-violation")
        .join("Cargo.toml");
    let source = std::fs::read_to_string(&file).expect("fixture should exist");
    let violations = jobs_lint::network_lint::scan_cargo_toml(&file, &source);
    assert!(
        !violations.is_empty(),
        "expected the planted reqwest dependency ({}) to be flagged",
        file.display()
    );
}

#[test]
fn planted_package_lab_path_and_secret_fail() {
    if skip_without_fixtures() {
        return;
    }
    let dir = fixtures_root().join("package-violation").join("dist");
    let violations = jobs_lint::package_scan::scan_directory(&dir);
    assert!(
        violations.iter().any(|v| v.detail.contains("lab path")),
        "expected the planted lab path in {} to be flagged, got: {:#?}",
        dir.display(),
        violations
    );
    assert!(
        violations.iter().any(|v| v.detail.contains("secret")),
        "expected the planted secret in {} to be flagged, got: {:#?}",
        dir.display(),
        violations
    );
}

#[test]
fn all_three_planted_violations_are_distinct_and_all_fail() {
    if skip_without_fixtures() {
        return;
    }
    // Belt-and-braces count check matching the M2 breakpoint's "3 / 3 fail
    // as expected" wording directly.
    let mut failed = 0;

    let ts_file = fixtures_root()
        .join("ts-network-violation")
        .join("example.ts");
    let ts_source = std::fs::read_to_string(&ts_file).unwrap();
    if !jobs_lint::network_lint::scan_ts_source(&ts_file, &ts_source).is_empty() {
        failed += 1;
    }

    let cargo_file = fixtures_root()
        .join("rust-network-violation")
        .join("Cargo.toml");
    let cargo_source = std::fs::read_to_string(&cargo_file).unwrap();
    if !jobs_lint::network_lint::scan_cargo_toml(&cargo_file, &cargo_source).is_empty() {
        failed += 1;
    }

    let package_dir = fixtures_root().join("package-violation").join("dist");
    if !jobs_lint::package_scan::scan_directory(&package_dir).is_empty() {
        failed += 1;
    }

    assert_eq!(
        failed, 3,
        "expected all 3 planted violations to fail their scan"
    );
}

#[test]
fn lint_on_the_real_tree_passes() {
    let report = jobs_lint::run_guard(&workspace_root());
    assert!(
        report.passed(),
        "lint should pass clean on the real workspace tree, found: {:#?}",
        report.violations
    );
}
