//! `jobs mutation [--rust|--ts] [--module X] [--baseline]` (the design notes): runs the two mutation
//! tools over the safety-critical modules listed in `mutation/modules.json` and writes `mutation/REPORT.md`.
//! Slow on purpose, so it is NOT part of `verify`. Rust goes through cargo-mutants, TypeScript through Stryker's
//! command runner (it drives `node --test`; there is no official node:test runner).
//!
//! Each run leaves `mutation/results/<id>.json`: the first run of a module is kept as its `baseline`, the latest run
//! as `latest` (`--baseline` replaces the baseline). `REPORT.md` is regenerated between two marker lines; the notes
//! outside the markers are written by hand and kept.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const BEGIN: &str = "<!-- jobs-mutation:begin -->";
const END: &str = "<!-- jobs-mutation:end -->";
/// A module that scores below this needs either more tests or a justified survivor list.
pub const TARGET_PERCENT: f64 = 85.0;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Options {
    pub rust: bool,
    pub ts: bool,
    pub module: Option<String>,
    pub baseline: bool,
    pub report_only: bool,
}

pub fn parse_args(args: &[String]) -> Result<Options, String> {
    let mut opts = Options::default();
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--rust" => opts.rust = true,
            "--ts" => opts.ts = true,
            "--baseline" => opts.baseline = true,
            "--report" => opts.report_only = true,
            "--module" => match it.next() {
                Some(id) => opts.module = Some(id.clone()),
                None => return Err("--module needs a module id".to_string()),
            },
            other => return Err(format!("unknown option '{other}'")),
        }
    }
    if !opts.rust && !opts.ts {
        opts.rust = true;
        opts.ts = true;
    }
    Ok(opts)
}

/// What one tool run found in one module.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RunStats {
    pub killed: u32,
    pub timeout: u32,
    pub survived: u32,
    /// Mutants that did not compile or could not run; they are not counted either way.
    pub unviable: u32,
    pub seconds: u64,
    pub date: String,
    pub survivors: Vec<String>,
}

impl RunStats {
    pub fn tested(&self) -> u32 {
        self.killed + self.timeout + self.survived
    }

    /// Caught mutants (killed or timed out) over every mutant that could run, as a percentage.
    pub fn score(&self) -> f64 {
        match self.tested() {
            0 => 100.0,
            n => f64::from(self.killed + self.timeout) * 100.0 / f64::from(n),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ModuleResult {
    pub id: String,
    pub lang: String,
    pub baseline: Option<RunStats>,
    pub latest: Option<RunStats>,
}

fn today() -> String {
    // No date crate in this workspace: days since the epoch is enough to tell two runs apart.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("day {}", secs / 86_400)
}

fn load_modules(root: &Path) -> Result<Value, String> {
    let path = root.join("mutation").join("modules.json");
    let text =
        fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{} is not valid JSON: {e}", path.display()))
}

fn results_path(root: &Path, id: &str) -> PathBuf {
    root.join("mutation")
        .join("results")
        .join(format!("{id}.json"))
}

pub fn load_result(root: &Path, id: &str) -> Option<ModuleResult> {
    let text = fs::read_to_string(results_path(root, id)).ok()?;
    serde_json::from_str(&text).ok()
}

fn save_result(root: &Path, result: &ModuleResult) -> Result<(), String> {
    let path = results_path(root, &result.id);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(result).map_err(|e| e.to_string())?;
    fs::write(&path, text + "\n").map_err(|e| e.to_string())
}

fn record(
    root: &Path,
    id: &str,
    lang: &str,
    stats: RunStats,
    replace_baseline: bool,
) -> Result<(), String> {
    let mut result = load_result(root, id).unwrap_or_else(|| ModuleResult {
        id: id.to_string(),
        lang: lang.to_string(),
        ..ModuleResult::default()
    });
    if replace_baseline || result.baseline.is_none() {
        result.baseline = Some(stats.clone());
    }
    result.latest = Some(stats);
    save_result(root, &result)
}

fn strings(value: &Value, key: &str) -> Vec<String> {
    value[key]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

// ---------------------------------------------------------------- cargo-mutants

/// Reads cargo-mutants' `outcomes.json` and `missed.txt` from its output directory.
pub fn read_cargo_outcomes(out_dir: &Path) -> Result<RunStats, String> {
    let dir = out_dir.join("mutants.out");
    let text = fs::read_to_string(dir.join("outcomes.json"))
        .map_err(|e| format!("no outcomes.json in {}: {e}", dir.display()))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let count = |k: &str| v[k].as_u64().unwrap_or(0) as u32;
    let survivors = fs::read_to_string(dir.join("missed.txt"))
        .map(|t| {
            t.lines()
                .filter(|l| !l.trim().is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(RunStats {
        killed: count("caught"),
        timeout: count("timeout"),
        survived: count("missed"),
        unviable: count("unviable"),
        seconds: 0,
        date: today(),
        survivors,
    })
}

/// The optional narrowing of a Rust module (`modules.json`): `examineRe` keeps only the mutants whose name matches
/// (cargo-mutants `--examine-re`, for one function inside a file), and `testArgs` are handed to `cargo test` after `--`
/// (so a mutant is judged by the tests that cover that code instead of the whole crate's).
pub fn rust_scope_args(module: &Value) -> Vec<String> {
    let mut args = Vec::new();
    for re in strings(module, "examineRe") {
        args.push("--examine-re".to_string());
        args.push(re);
    }
    let test_args = strings(module, "testArgs");
    if !test_args.is_empty() {
        args.push("--".to_string());
        args.extend(test_args);
    }
    args
}

/// Where mutation output, Stryker's sandbox and cargo-mutants' per-mutant build copies live: `$JOBS_DATA_DIR/mutation-target`
/// when that variable is set (the data drive), otherwise `<root>/target/mutation` exactly as before. The normal
/// workspace `target/` is never used for mutation when the data root is set, and stays on the fast drive for builds.
pub fn mutation_dir(root: &Path, data: Option<&std::ffi::OsStr>) -> PathBuf {
    match data {
        Some(d) if !d.to_string_lossy().trim().is_empty() => {
            PathBuf::from(d).join("mutation-target")
        }
        _ => root.join("target").join("mutation"),
    }
}

fn data_root() -> Option<std::ffi::OsString> {
    std::env::var_os(crate::verify::DATA_DIR_ENV).filter(|d| !d.to_string_lossy().trim().is_empty())
}

/// With a data root: a scratch folder inside the mutation directory, handed to the child as TMP, TEMP and TMPDIR so the
/// per-mutant build copies (and the temp dirs the tests make) land there, not on the system drive. The caller removes it.
fn work_dir(base: &Path, id: &str, cmd: &mut Command) -> Option<PathBuf> {
    data_root()?;
    let work = base.join("work").join(id);
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).ok()?;
    cmd.env("TMP", &work)
        .env("TEMP", &work)
        .env("TMPDIR", &work);
    Some(work)
}

fn run_rust_module(root: &Path, module: &Value) -> Result<RunStats, String> {
    let id = module["id"].as_str().unwrap_or("?");
    let package = module["package"]
        .as_str()
        .ok_or("a Rust module needs a package")?;
    let base = mutation_dir(root, data_root().as_deref());
    let out_dir = base.join(id);
    let _ = fs::remove_dir_all(&out_dir);
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let jobs = std::env::var("JOBS_MUTATION_JOBS").unwrap_or_else(|_| "4".to_string());
    let mut cmd = Command::new("cargo");
    cmd.current_dir(root)
        .args([
            "mutants",
            "-p",
            package,
            "--no-shuffle",
            "-j",
            &jobs,
            "--config",
        ])
        .arg(root.join("mutation").join("cargo-mutants.toml"))
        .arg("--output")
        .arg(&out_dir);
    for file in strings(module, "files") {
        cmd.args(["--file", &file]);
    }
    cmd.args(rust_scope_args(module));
    let work = work_dir(&base, id, &mut cmd);
    let started = Instant::now();
    let status = cmd
        .status()
        .map_err(|e| format!("could not start cargo mutants (cargo install cargo-mutants): {e}"));
    // Per-mutant scratch is cargo-mutants' own to delete; sweep whatever a killed run left behind.
    if let Some(w) = &work {
        let _ = fs::remove_dir_all(w);
    }
    let status = status?;
    // cargo-mutants exits 2 when mutants were missed and 3 on timeouts; both are results, not failures.
    if !matches!(status.code(), Some(0) | Some(2) | Some(3)) {
        return Err(format!("cargo mutants for {id} exited with {status}"));
    }
    let mut stats = read_cargo_outcomes(&out_dir)?;
    stats.seconds = started.elapsed().as_secs();
    Ok(stats)
}

// ---------------------------------------------------------------- Stryker

/// Reads Stryker's mutation-testing-elements JSON report.
pub fn read_stryker_report(path: &Path) -> Result<RunStats, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("no Stryker report at {}: {e}", path.display()))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut stats = RunStats {
        date: today(),
        ..RunStats::default()
    };
    let files = v["files"]
        .as_object()
        .ok_or("the Stryker report has no files")?;
    for (file, entry) in files {
        for m in entry["mutants"].as_array().into_iter().flatten() {
            match m["status"].as_str().unwrap_or("") {
                "Killed" => stats.killed += 1,
                "Timeout" => stats.timeout += 1,
                "Survived" | "NoCoverage" => {
                    stats.survived += 1;
                    let line = m["location"]["start"]["line"].as_u64().unwrap_or(0);
                    let kind = m["mutatorName"].as_str().unwrap_or("?");
                    let replacement: String = m["replacement"]
                        .as_str()
                        .unwrap_or("")
                        .chars()
                        .take(70)
                        .collect();
                    stats.survivors.push(format!(
                        "{file}:{line} {kind} -> {}",
                        replacement.replace('\n', " ")
                    ));
                }
                _ => stats.unviable += 1,
            }
        }
    }
    stats.survivors.sort();
    Ok(stats)
}

/// The Stryker configuration for one module: the shared base file plus the module's own mutate list and test command.
pub fn stryker_config(root: &Path, module: &Value) -> Result<Value, String> {
    stryker_config_in(root, module, None)
}

/// As `stryker_config`; `out_base` (the data-drive mutation directory) moves Stryker's sandbox and report there.
pub fn stryker_config_in(
    root: &Path,
    module: &Value,
    out_base: Option<&Path>,
) -> Result<Value, String> {
    let id = module["id"].as_str().unwrap_or("?");
    let base_text = fs::read_to_string(root.join("mutation").join("stryker.base.json"))
        .map_err(|e| e.to_string())?;
    let mut config: Value = serde_json::from_str(&base_text).map_err(|e| e.to_string())?;
    let cwd = module["cwd"].as_str().unwrap_or("extension");
    let test_dir = module["testDir"].as_str().unwrap_or("");
    let preload = module["preload"].as_str().unwrap_or("./src/testEnv.ts");
    let run_dir = root.join(cwd).join(test_dir);
    let tests: Vec<String> = strings(module, "tests")
        .into_iter()
        .filter(|t| run_dir.join(t).is_file())
        .collect();
    if tests.is_empty() {
        return Err(format!("module {id} has no test files that exist"));
    }
    let mut command = format!(
        "node --import tsx --import {preload} --test {}",
        tests.join(" ")
    );
    if !test_dir.is_empty() {
        command = format!("cd {test_dir} && {command}");
    }
    let depth = if cwd == "." {
        String::new()
    } else {
        "../".repeat(cwd.matches('/').count() + 1)
    };
    config["mutate"] = json!(strings(module, "mutate"));
    config["commandRunner"] = json!({ "command": command });
    if let Some(base) = out_base {
        config["jsonReporter"] =
            json!({ "fileName": base.join(format!("{id}.json")).to_string_lossy() });
        config["tempDirName"] = json!(base.join(format!("stryker-{id}")).to_string_lossy());
    } else {
        config["jsonReporter"] = json!({ "fileName": format!("{depth}target/mutation/{id}.json") });
        config["tempDirName"] = json!(format!("{depth}target/mutation/stryker-{id}"));
    }
    let excluded = strings(module, "excludeMutations");
    if !excluded.is_empty() {
        config["mutator"] = json!({ "excludedMutations": excluded });
    }
    if cwd == "." {
        // Working from the workspace root keeps extension/ and headless/ side by side, which headless imports need.
        // A module may name top-level folders its tests read (`keep`), which then stay in the sandbox.
        let keep = strings(module, "keep");
        let mut ignore: Vec<Value> = [
            "/target",
            "/dist",
            "/dist-legacy",
            "/Distributions",
            "/sandbox",
            "/probe",
            "/scripts",
            "/contracts",
            "/guard-fixtures",
            "/mutation",
            "/extension/dist",
            "/extension/bin",
            "/extension/out",
            "/extension/media",
            "/extension/source",
            "/extension/test-output",
            "/extension/.cache",
            "/headless/dist",
            "/headless/bin",
            "*.vsix",
        ]
        .iter()
        .map(|s| json!(s))
        .collect();
        // Every jobs-* crate is left out of the copy unless the module keeps it.
        if let Ok(entries) = fs::read_dir(root) {
            let mut crates: Vec<String> = entries
                .flatten()
                .filter_map(|e| e.file_name().to_str().map(String::from))
                .filter(|n| n.starts_with("jobs-") && !keep.contains(n))
                .collect();
            crates.sort();
            ignore.extend(crates.iter().map(|n| json!(format!("/{n}"))));
        }
        ignore.extend(
            config["ignorePatterns"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
        );
        config["ignorePatterns"] = json!(ignore);
    }
    Ok(config)
}

fn run_ts_module(root: &Path, module: &Value) -> Result<RunStats, String> {
    let id = module["id"].as_str().unwrap_or("?");
    let cwd = module["cwd"].as_str().unwrap_or("extension");
    let out = mutation_dir(root, data_root().as_deref());
    let config = stryker_config_in(root, module, data_root().is_some().then_some(out.as_path()))?;
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let config_path = out.join(format!("stryker-{id}.json"));
    fs::write(
        &config_path,
        serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    // Stryker is a devDependency of extension/ and headless/; either install runs the same version.
    let bin = ["extension", "headless"]
        .iter()
        .map(|d| {
            root.join(d)
                .join("node_modules")
                .join("@stryker-mutator")
                .join("core")
                .join("bin")
                .join("stryker.js")
        })
        .find(|p| p.is_file())
        .ok_or("Stryker is not installed (npm install in extension/)")?;
    let started = Instant::now();
    let _ = fs::remove_file(out.join(format!("{id}.json")));
    let mut cmd = Command::new("node");
    cmd.current_dir(root.join(cwd))
        .arg(&bin)
        .arg("run")
        .arg(&config_path);
    let work = work_dir(&out, id, &mut cmd);
    let status = cmd
        .status()
        .map_err(|e| format!("could not start Stryker: {e}"));
    if let Some(w) = &work {
        let _ = fs::remove_dir_all(w);
    }
    let status = status?;
    let report = out.join(format!("{id}.json"));
    if !report.is_file() {
        return Err(format!("Stryker for {id} wrote no report (exit {status})"));
    }
    let mut stats = read_stryker_report(&report)?;
    stats.seconds = started.elapsed().as_secs();
    Ok(stats)
}

// ---------------------------------------------------------------- report

fn fmt_time(seconds: u64) -> String {
    if seconds >= 60 {
        format!("{}m{:02}s", seconds / 60, seconds % 60)
    } else {
        format!("{seconds}s")
    }
}

fn cell(stats: &Option<RunStats>) -> String {
    match stats {
        Some(s) => format!(
            "{:.1}% ({}/{})",
            s.score(),
            s.killed + s.timeout,
            s.tested()
        ),
        None => "-".to_string(),
    }
}

/// The generated part of REPORT.md: before and after per module, run times, and every survivor of the latest run.
pub fn render_section(results: &[ModuleResult]) -> String {
    let mut out = String::new();
    out.push_str("## Scores (generated by `jobs mutation`)\n\n");
    out.push_str("Score = (killed + timed out) / (killed + timed out + survived). Unviable mutants (do not compile) are left out.\n\n");
    out.push_str("| Module | Tool | Baseline | Latest | Survivors | Target | Run time |\n|---|---|---|---|---|---|---|\n");
    for r in results {
        let tool = if r.lang == "rust" {
            "cargo-mutants"
        } else {
            "Stryker"
        };
        let (survivors, target, time) = match &r.latest {
            Some(s) => (
                s.survived.to_string(),
                if s.score() >= TARGET_PERCENT {
                    "met"
                } else {
                    "see notes"
                },
                fmt_time(s.seconds),
            ),
            None => ("-".to_string(), "-", "-".to_string()),
        };
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} | {} | {} |\n",
            r.id,
            tool,
            cell(&r.baseline),
            cell(&r.latest),
            survivors,
            target,
            time
        ));
    }
    out.push_str("\n### Surviving mutants of the latest run\n");
    for r in results {
        let Some(s) = &r.latest else { continue };
        if s.survivors.is_empty() {
            continue;
        }
        out.push_str(&format!("\n**{}** ({})\n\n", r.id, s.survivors.len()));
        for line in &s.survivors {
            out.push_str(&format!("- `{}`\n", line.replace('`', "'")));
        }
    }
    out
}

/// Replaces the generated section of `existing` (or appends it), keeping every hand-written line outside the markers.
pub fn splice_report(existing: &str, section: &str) -> String {
    let block = format!("{BEGIN}\n{section}{END}\n");
    match (existing.find(BEGIN), existing.find(END)) {
        (Some(start), Some(end)) if end > start => {
            let after = &existing[end + END.len()..];
            format!(
                "{}{}{}",
                &existing[..start],
                block,
                after.strip_prefix('\n').unwrap_or(after)
            )
        }
        _ if existing.trim().is_empty() => format!("# J.O.B.S mutation testing report\n\n{block}"),
        _ => format!("{}\n{block}", existing.trim_end()),
    }
}

pub fn write_report(root: &Path) -> Result<PathBuf, String> {
    let modules = load_modules(root)?;
    let mut results = Vec::new();
    for (lang, key) in [("rust", "rust"), ("ts", "ts")] {
        for m in modules[key].as_array().into_iter().flatten() {
            let id = m["id"].as_str().unwrap_or("?");
            results.push(load_result(root, id).unwrap_or(ModuleResult {
                id: id.to_string(),
                lang: lang.to_string(),
                ..ModuleResult::default()
            }));
        }
    }
    let path = root.join("mutation").join("REPORT.md");
    let existing = fs::read_to_string(&path).unwrap_or_default();
    fs::write(&path, splice_report(&existing, &render_section(&results)))
        .map_err(|e| e.to_string())?;
    Ok(path)
}

pub fn run(root: &Path, args: &[String]) -> ExitCode {
    let opts = match parse_args(args) {
        Ok(o) => o,
        Err(msg) => {
            eprintln!("jobs mutation: {msg}. Usage: jobs mutation [--rust|--ts] [--module X] [--baseline] [--report]");
            return ExitCode::FAILURE;
        }
    };
    let modules = match load_modules(root) {
        Ok(m) => m,
        Err(msg) => {
            eprintln!("jobs mutation: {msg}");
            return ExitCode::FAILURE;
        }
    };
    let mut failed = false;
    if !opts.report_only {
        for (lang, key, wanted) in [("rust", "rust", opts.rust), ("ts", "ts", opts.ts)] {
            if !wanted {
                continue;
            }
            for module in modules[key].as_array().into_iter().flatten() {
                let id = module["id"].as_str().unwrap_or("?");
                if opts.module.as_deref().is_some_and(|m| m != id) {
                    continue;
                }
                println!("jobs mutation: {lang} module {id}");
                let outcome = if lang == "rust" {
                    run_rust_module(root, module)
                } else {
                    run_ts_module(root, module)
                };
                match outcome {
                    Ok(stats) => {
                        println!("jobs mutation: {id}: {:.1}% ({} caught, {} survived, {} unviable) in {}", stats.score(), stats.killed + stats.timeout, stats.survived, stats.unviable, fmt_time(stats.seconds));
                        if let Err(e) = record(root, id, lang, stats, opts.baseline) {
                            eprintln!("jobs mutation: could not save {id}: {e}");
                            failed = true;
                        }
                    }
                    Err(e) => {
                        eprintln!("jobs mutation: {id} failed: {e}");
                        failed = true;
                    }
                }
                // Keep the report current after every module, so a long run that is stopped still leaves a record.
                if let Err(e) = write_report(root) {
                    eprintln!("jobs mutation: {e}");
                }
            }
        }
    }
    match write_report(root) {
        Ok(path) => println!("jobs mutation: report at {}", path.display()),
        Err(e) => {
            eprintln!("jobs mutation: {e}");
            failed = true;
        }
    }
    if failed {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|i| i.to_string()).collect()
    }

    #[test]
    fn mutation_output_goes_to_the_data_root_only_when_it_is_set() {
        let root = Path::new("ws");
        assert_eq!(
            mutation_dir(root, None),
            root.join("target").join("mutation")
        );
        assert_eq!(
            mutation_dir(root, Some(std::ffi::OsStr::new(" "))),
            root.join("target").join("mutation")
        );
        assert_eq!(
            mutation_dir(root, Some(std::ffi::OsStr::new("data"))),
            Path::new("data").join("mutation-target")
        );
    }

    #[test]
    fn no_flag_means_both_tools() {
        let o = parse_args(&[]).unwrap();
        assert!(o.rust && o.ts && o.module.is_none());
    }

    #[test]
    fn one_tool_and_a_module() {
        let o = parse_args(&s(&["--ts", "--module", "roles"])).unwrap();
        assert!(o.ts && !o.rust);
        assert_eq!(o.module.as_deref(), Some("roles"));
    }

    #[test]
    fn a_rust_module_can_be_narrowed_to_a_function_and_to_the_tests_that_cover_it() {
        let m = json!({"id": "x", "package": "p", "files": ["a.rs"]});
        assert!(
            rust_scope_args(&m).is_empty(),
            "nothing asked, nothing added"
        );
        let m =
            json!({"examineRe": ["in handle$", "in other"], "testArgs": ["--lib", "learn_rpc"]});
        assert_eq!(
            rust_scope_args(&m),
            s(&[
                "--examine-re",
                "in handle$",
                "--examine-re",
                "in other",
                "--",
                "--lib",
                "learn_rpc"
            ]),
            "the test arguments come last, after the double dash"
        );
        let only_re = json!({"examineRe": ["f"]});
        assert_eq!(rust_scope_args(&only_re), s(&["--examine-re", "f"]));
    }

    #[test]
    fn bad_options_are_refused() {
        assert!(parse_args(&s(&["--bogus"])).is_err());
        assert!(parse_args(&s(&["--module"])).is_err());
    }

    #[test]
    fn score_counts_timeouts_as_caught_and_ignores_unviable() {
        let stats = RunStats {
            killed: 6,
            timeout: 2,
            survived: 2,
            unviable: 9,
            ..RunStats::default()
        };
        assert_eq!(stats.tested(), 10);
        assert!((stats.score() - 80.0).abs() < 1e-9);
        assert!((RunStats::default().score() - 100.0).abs() < 1e-9);
    }

    #[test]
    fn splice_keeps_hand_written_notes() {
        let first = splice_report("", "one\n");
        assert!(first.contains("one") && first.starts_with("# J.O.B.S"));
        let with_notes = format!("{first}\n## Notes\nkept\n");
        let second = splice_report(&with_notes, "two\n");
        assert!(second.contains("two") && !second.contains("one") && second.contains("kept"));
    }

    include!("../tests/support/scratch.rs");

    #[test]
    fn stryker_report_parses_statuses() {
        let dir =
            scratch_register(std::env::temp_dir().join(format!("jobs-mut-{}", std::process::id())));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("r.json");
        let report = json!({"files": {"a.ts": {"mutants": [
            {"status": "Killed", "mutatorName": "X", "location": {"start": {"line": 1}}},
            {"status": "Timeout", "mutatorName": "X", "location": {"start": {"line": 2}}},
            {"status": "Survived", "mutatorName": "EqualityOperator", "replacement": "a >= b", "location": {"start": {"line": 3}}},
            {"status": "NoCoverage", "mutatorName": "Y", "replacement": "", "location": {"start": {"line": 4}}},
            {"status": "CompileError", "mutatorName": "Z", "location": {"start": {"line": 5}}}
        ]}}});
        fs::write(&path, report.to_string()).unwrap();
        let stats = read_stryker_report(&path).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(
            (stats.killed, stats.timeout, stats.survived, stats.unviable),
            (1, 1, 2, 1)
        );
        assert_eq!(stats.survivors[0], "a.ts:3 EqualityOperator -> a >= b");
    }
}
