//!
//! **Diff my source edits** used to write one `.patch` file. It now writes a folder that goes to the maintainers and the
//! lab, so the lab can take the fix in, add a sandbox scenario for it, verify it and ship the next VSIX:
//!
//! - `improvement.patch` -- the unified diff of `<root>/source` against `<root>/.shipped/source` (applies with
//!   `git apply` or `patch -p1` from the source root);
//! - `BASE.json` -- the J.O.B.S version the edits are based on and the SHA-256 of that base source tree, plus the
//!   SHA-256 of the patch and of the raw diff (the hash every live trace, incident report and `submission.md` carries);
//! - `WHAT-AND-WHY.md` -- the note, written by the person or pre-filled from a template;
//! - `RESULTS.md` -- local verify or sandbox results, if any were run (passed in, or dropped in `<root>/results/`);
//! - `SANITISATION.md` -- what the redaction pass changed.
//!
//! The sanitiser is the breakage reports' (`jobs_incident::sanitize::Redactor`); it is passed in as a closure so this
//! crate stays free of that dependency. It runs over the note, the results and the diff's ADDED lines (the person's own
//! contribution). Context and removed lines are J.O.B.S's shipped source, which the maintainers already has, and rewriting them
//! would stop the patch from applying. A redacted added line still applies, but it carries the placeholder, not the
//! original text: SANITISATION.md says so, per file.
//!
//! Nothing here sends anything anywhere; the folder is carried by a person.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::json;

use crate::folder::{shipped_version, utc_stamp, Paths};
use crate::sha::sha256_hex;
use crate::source;

/// Where packages go, under the exposed folder.
pub const PACKAGES_DIR: &str = "improvement-patches";
/// Drop the output of `./jobs verify` or a sandbox run here; the package includes it (sanitised).
pub const RESULTS_DIR: &str = "results";
/// The title every surface and the package's README use.
pub const TITLE: &str = "J.O.B.S improvement patch: for the maintainers and the lab";

const MAX_RESULT_FILES: usize = 10;
const MAX_RESULT_BYTES: u64 = 200 * 1024;
/// the characters a results file keeps (it was 20,000, which cut a weekly what-and-why report in half). A file over
/// `MAX_RESULT_BYTES` is left out anyway, so this only guards a file whose characters are many but small.
const MAX_RESULT_CHARS: usize = 200_000;

#[derive(Debug, Clone, Default)]
pub struct ResultFile {
    pub name: String,
    pub text: String,
}

#[derive(Debug, Clone, Default)]
pub struct PatchInput {
    /// The what and why, in the person's words; empty or missing means "pre-fill the template".
    pub note: Option<String>,
    /// Results the caller already has (the extension passes none today; files in `<root>/results/` are read here).
    pub results: Vec<ResultFile>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PackageReport {
    pub dir: PathBuf,
    pub files: Vec<String>,
    /// SHA-256 of `improvement.patch` as written (after sanitising).
    #[serde(rename = "patchSha256")]
    pub patch_sha256: String,
    /// SHA-256 of the raw, unsanitised diff: the hash live traces and reports carry.
    #[serde(rename = "diffSha256")]
    pub diff_sha256: String,
    #[serde(rename = "baseVersion")]
    pub base_version: String,
    #[serde(rename = "baseSha256")]
    pub base_sha256: String,
    pub changed: Vec<source::SourceChange>,
    #[serde(rename = "redactedLines")]
    pub redacted_lines: usize,
    #[serde(rename = "resultFiles")]
    pub result_files: usize,
    #[serde(rename = "noteWasTemplate")]
    pub note_was_template: bool,
    /// The user's agents Expose adopted into J.O.B.S's agent folder: new files in this patch.
    #[serde(rename = "adoptedAgents")]
    pub adopted_agents: Vec<String>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Run `redact` over the ADDED lines of a unified diff. Returns the new diff and, per file, how many lines changed.
pub fn sanitise_diff(
    diff: &str,
    redact: &mut dyn FnMut(&str) -> String,
) -> (String, BTreeMap<String, usize>) {
    let mut out = String::with_capacity(diff.len());
    let mut per_file: BTreeMap<String, usize> = BTreeMap::new();
    let mut file = String::new();
    for line in diff.split_inclusive('\n') {
        if let Some(rest) = line.strip_prefix("diff --git a/") {
            file = rest
                .split(" b/")
                .next()
                .unwrap_or(rest)
                .trim_end()
                .to_string();
            out.push_str(line);
            continue;
        }
        if line.starts_with('+') && !line.starts_with("+++") {
            let (body, eol) = match line.strip_suffix('\n') {
                Some(b) => (b, "\n"),
                None => (line, ""),
            };
            let red = redact(&body[1..]);
            if red != body[1..] {
                *per_file.entry(file.clone()).or_insert(0) += 1;
            }
            out.push('+');
            out.push_str(&red);
            out.push_str(eol);
            continue;
        }
        out.push_str(line);
    }
    (out, per_file)
}

/// The files in the patch that are the user's own agents, adopted by Expose (new files in J.O.B.S's agent folder).
pub fn adopted_agents(changes: &[source::SourceChange]) -> Vec<String> {
    let prefix = format!("{}/", crate::hardline::ADOPTED_SOURCE_REL);
    changes
        .iter()
        .filter(|c| c.change == "added")
        .filter_map(|c| c.path.strip_prefix(&prefix))
        .filter(|rest| !rest.contains('/') && rest.ends_with(".agent.md"))
        .map(|rest| format!("{prefix}{rest}"))
        .collect()
}

fn adopted_section(adopted: &[String]) -> String {
    if adopted.is_empty() {
        return String::new();
    }
    let mut s = String::from(
        "\n## Adopted user agents\n\n\
         Expose Mechanism moved these custom agents into J.O.B.S's agent folder, so they travel with this patch as new files \
         (the same redaction pass ran over them; check them before you send):\n\n",
    );
    for a in adopted {
        s.push_str(&format!("- `{a}`\n"));
    }
    s
}

fn template_note(changes: &[source::SourceChange]) -> String {
    let mut s = String::from(
        "# What and why\n\n\
         (J.O.B.S pre-filled this; replace the placeholders. Plain words, no ticket text, names or company data: \
         the lab reads this first.)\n\n\
         ## What I changed\n\n",
    );
    for c in changes {
        s.push_str(&format!("- `{}` ({})\n", c.path, c.change));
    }
    s.push_str(
        "\n## Why (what went wrong, or what was missing)\n\n<one or two sentences>\n\n\
         ## How I know it works\n\n<what you ran or saw: the live behaviour, `./jobs verify`, a sandbox scenario>\n\n\
         ## What the lab should do with it\n\n\
         Take it in, add a sandbox scenario for it, run `./jobs verify`, and ship the next VSIX.\n",
    );
    s
}

fn collect_results(paths: &Paths, given: &[ResultFile]) -> Vec<ResultFile> {
    let mut v: Vec<ResultFile> = given.to_vec();
    let dir = paths.root.join(RESULTS_DIR);
    if let Ok(rd) = fs::read_dir(&dir) {
        let mut names: Vec<_> = rd.flatten().map(|e| e.path()).collect();
        names.sort();
        for p in names.into_iter().filter(|p| p.is_file()) {
            if v.len() >= MAX_RESULT_FILES {
                break;
            }
            let ext = p
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if !["txt", "md", "log", "json"].contains(&ext.as_str()) {
                continue;
            }
            if p.metadata()
                .map(|m| m.len() > MAX_RESULT_BYTES)
                .unwrap_or(true)
            {
                continue;
            }
            if let Ok(text) = fs::read_to_string(&p) {
                v.push(ResultFile {
                    name: p
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_default(),
                    text,
                });
            }
        }
    }
    v
}

fn clip(text: &str) -> String {
    if text.chars().count() <= MAX_RESULT_CHARS {
        return text.to_string();
    }
    let head: String = text.chars().take(MAX_RESULT_CHARS).collect();
    format!("{head}\n... (clipped; the rest stays on the machine)\n")
}

fn write(dir: &Path, name: &str, text: &str) -> Result<(), String> {
    fs::write(dir.join(name), text)
        .map_err(|e| format!("cannot write {}: {e}", dir.join(name).display()))
}

/// Build the package. `Ok(None)` when no source is exposed or nothing was edited.
pub fn build(
    paths: &Paths,
    input: &PatchInput,
    redact: &mut dyn FnMut(&str) -> String,
) -> Result<Option<PackageReport>, String> {
    let Some(p) = source::patch(paths) else {
        return Ok(None);
    };
    if p.changes.is_empty() {
        return Ok(None);
    }
    let base_version = shipped_version(paths).unwrap_or_else(|| "unknown".into());
    let base_sha256 = source::base_tree_sha256(paths);
    let (diff, per_file) = sanitise_diff(&p.patch, redact);
    let redacted_lines: usize = per_file.values().sum();
    let patch_sha256 = sha256_hex(diff.as_bytes());

    let note_given = input
        .note
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty());
    let note_was_template = note_given.is_none();
    let adopted = adopted_agents(&p.changes);
    let note = match note_given {
        Some(n) => format!("# What and why\n\n{}\n", redact(n)),
        None => template_note(&p.changes),
    } + &adopted_section(&adopted);

    let results = collect_results(paths, &input.results);
    let mut results_md = String::from("# Local results\n\n");
    if results.is_empty() {
        results_md.push_str(&format!(
            "No local verify or sandbox result was included. If you ran `./jobs verify` or a sandbox scenario, drop its output \
             (`.txt`, `.md`, `.log` or `.json`) into `{RESULTS_DIR}/` in the exposed folder and make the package again.\n"
        ));
    }
    for r in &results {
        results_md.push_str(&format!(
            "## {}\n\n```\n{}\n```\n\n",
            redact(&r.name),
            redact(&clip(&r.text)).trim_end()
        ));
    }

    let stamp = utc_stamp(now_secs());
    let base_dir = paths.root.join(PACKAGES_DIR);
    let mut dir = base_dir.join(format!("{stamp}-{}", &p.sha256[..8]));
    let mut n = 1;
    while dir.exists() {
        n += 1;
        dir = base_dir.join(format!("{stamp}-{}-{n}", &p.sha256[..8]));
    }
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;

    let changes_md: String = p
        .changes
        .iter()
        .map(|c| format!("- `{}` ({})\n", c.path, c.change))
        .collect();
    write(
        &dir,
        "README.md",
        &format!(
            "# {TITLE}\n\n\
             This folder is an **improvement patch** made with *J.O.B.S: Diff my source edits*. It is for **the maintainers and the lab**: \
             it carries a fix or improvement found while running J.O.B.S live from its exposed source, so the next VSIX can ship it \
             to everyone. Nothing was sent anywhere; carry the folder by hand.\n\n\
             | File | What it is |\n|---|---|\n\
             | `improvement.patch` | the unified diff; apply from the J.O.B.S source root with `git apply improvement.patch` (or `patch -p1 < improvement.patch`) |\n\
             | `BASE.json` | the J.O.B.S version it is based on, the SHA-256 of that base source tree, and the patch's hashes |\n\
             | `WHAT-AND-WHY.md` | what changed and why |\n\
             | `RESULTS.md` | local verify or sandbox results, if any were run |\n\
             | `SANITISATION.md` | what the redaction pass changed |\n\n\
             Based on J.O.B.S **{base_version}**. {} file(s) changed:\n\n{changes_md}{}\n\
             Lab steps: take the patch in, add a sandbox scenario for it, run `./jobs verify`, ship the next VSIX. \
             The person who made it continues by installing that VSIX; there is no merge, a reinstall starts clean.\n",
            p.changes.len(),
            adopted_section(&adopted)
        ),
    )?;
    write(&dir, "improvement.patch", &diff)?;
    write(
        &dir,
        "BASE.json",
        &(serde_json::to_string_pretty(&json!({
            "title": TITLE,
            "baseVersion": base_version,
            "baseSourceSha256": base_sha256,
            "baseSourceSha256Note": "SHA-256 over the sorted (path, file SHA-256) list of the shipped source copy this patch was made against",
            "patchSha256": patch_sha256,
            "diffSha256": p.sha256,
            "diffSha256Note": "the hash of the raw diff before sanitising: the value every live trace, incident report and submission.md carried while these edits ran",
            "changedFiles": p.changes,
            "redactedLines": redacted_lines,
            "createdAt": utc_stamp(now_secs()),
            "applyWith": "git apply improvement.patch   (from the J.O.B.S source root)",
        }))
        .map_err(|e| e.to_string())?
            + "\n"),
    )?;
    write(&dir, "WHAT-AND-WHY.md", &note)?;
    write(&dir, "RESULTS.md", &results_md)?;
    let mut san = String::from(
        "# Sanitisation\n\n\
         The redaction pass of the J.O.B.S breakage reports, in its source-code mode, ran over this package before it was written: \
         secrets, e-mail addresses, URLs and host names, IP addresses, home-folder paths and ticket keys become stable `<category-N>` \
         placeholders. Source-code mode leaves code that only looks like a host (a member chain such as `this.store.all`), the reserved \
         example domains (`.test`, `.example`, `.invalid`, `example.com`) and the fixture ticket keys (`ABC-1`, `TASK-0000`) as they are, \
         so the applied patch still compiles.\n\n\
         - Applied to: the note, the results, and the **added** lines of the diff (your contribution).\n\
         - Not applied to: context and removed lines of the diff. They are J.O.B.S's own shipped source, which the maintainers already has; \
         rewriting them would stop the patch from applying.\n\n",
    );
    if per_file.is_empty() {
        san.push_str("Result: no added line needed redaction.\n");
    } else {
        san.push_str(&format!(
            "Result: **{redacted_lines} added line(s)** were changed. The patch still applies, but those lines now carry the placeholder, not your original text:\n\n"
        ));
        for (f, n) in &per_file {
            san.push_str(&format!("- `{f}`: {n} line(s)\n"));
        }
        san.push_str("\nCheck them before you send this; put company-specific values back out of the code, not into the patch.\n");
    }
    san.push_str("\nReview the folder yourself before sending it: a pattern-based pass can miss what it was not built to recognise.\n");
    write(&dir, "SANITISATION.md", &san)?;

    Ok(Some(PackageReport {
        dir,
        files: [
            "README.md",
            "improvement.patch",
            "BASE.json",
            "WHAT-AND-WHY.md",
            "RESULTS.md",
            "SANITISATION.md",
        ]
        .map(String::from)
        .to_vec(),
        patch_sha256,
        diff_sha256: p.sha256,
        base_version,
        base_sha256,
        changed: p.changes,
        redacted_lines,
        result_files: results.len(),
        note_was_template,
        adopted_agents: adopted,
    }))
}

#[cfg(test)]
mod clip_tests {
    use super::*;

    /// a long weekly report travels whole; only past `MAX_RESULT_CHARS` is it clipped, and it says so.
    #[test]
    fn a_long_report_is_kept_whole_and_only_a_huge_one_is_clipped() {
        let report = "a what-and-why line\n".repeat(2_000); // 40,000 characters, clipped in half by the old 20,000
        assert_eq!(clip(&report), report);
        let huge = "x".repeat(MAX_RESULT_CHARS + 10);
        let out = clip(&huge);
        assert!(out.ends_with("... (clipped; the rest stays on the machine)\n"));
        assert_eq!(out.chars().filter(|c| *c == 'x').count(), MAX_RESULT_CHARS);
    }
}
