//! Dependency drift across repos: the same package declared at different
//! versions in two or more repos. Manifests read: `package.json`
//! (dependencies, devDependencies), `Cargo.toml` (dependencies tables),
//! `requirements.txt` (`name==x` / `>=`), `go.mod` (require). Package keys
//! carry their ecosystem (`npm:react`, `cargo:serde`, `pip:flask`,
//! `go:github.com/x/y`) so different ecosystems never collide.
//!
//! Versions are normalised by dropping range operators (`^ ~ >= = v`), so
//! `^18.2.0` and `18.2.0` agree. Drift is `Major` when the first
//! significant component differs (for `0.x`, the minor), else `Minor`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

const MAX_MANIFEST_BYTES: u64 = 1_000_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Manifest {
    pub repo: String,
    pub deps: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DriftKind {
    Major,
    Minor,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionAt {
    pub repo: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Drift {
    pub package: String,
    pub kind: DriftKind,
    pub versions: Vec<VersionAt>,
}

fn read_capped(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

pub fn normalize(version: &str) -> String {
    let v = version
        .trim()
        .trim_start_matches(|c: char| !c.is_ascii_digit());
    v.split([' ', ',', '|']).next().unwrap_or("").to_string()
}

fn significant(version: &str) -> String {
    let mut parts = version.split('.');
    let major = parts.next().unwrap_or("");
    if major == "0" {
        format!("0.{}", parts.next().unwrap_or("0"))
    } else {
        major.to_string()
    }
}

fn parse_package_json(text: &str, out: &mut BTreeMap<String, String>) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else {
        return;
    };
    for key in ["dependencies", "devDependencies"] {
        if let Some(obj) = v.get(key).and_then(|d| d.as_object()) {
            for (name, ver) in obj {
                if let Some(ver) = ver.as_str() {
                    out.insert(format!("npm:{name}"), ver.to_string());
                }
            }
        }
    }
}

fn quoted_after(text: &str, key: &str) -> Option<String> {
    let at = text.find(key)?;
    let rest = &text[at + key.len()..];
    let rest = rest.trim_start().strip_prefix('=')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    Some(rest[..rest.find('"')?].to_string())
}

fn parse_cargo_toml(text: &str, out: &mut BTreeMap<String, String>) {
    let mut table: Option<String> = None; // Some("") = a deps table, Some(name) = [dependencies.name]
    for line in text.lines() {
        let line = line.trim();
        if let Some(h) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            let h = h.trim();
            table = None;
            for base in [
                "dependencies",
                "dev-dependencies",
                "build-dependencies",
                "workspace.dependencies",
            ] {
                if h == base {
                    table = Some(String::new());
                } else if let Some(name) = h.strip_prefix(&format!("{base}.")) {
                    table = Some(name.trim_matches('"').to_string());
                }
            }
            continue;
        }
        let Some(t) = &table else { continue };
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if t.is_empty() {
            let Some((name, rest)) = line.split_once('=') else {
                continue;
            };
            let name = name.trim().trim_matches('"');
            let rest = rest.trim();
            let version = if let Some(r) = rest.strip_prefix('"') {
                r.find('"').map(|e| r[..e].to_string())
            } else {
                quoted_after(rest, "version")
            };
            if let Some(v) = version {
                out.insert(format!("cargo:{name}"), v);
            }
        } else if line.starts_with("version") {
            if let Some(v) = quoted_after(line, "version") {
                out.insert(format!("cargo:{t}"), v);
            }
        }
    }
}

fn parse_requirements(text: &str, out: &mut BTreeMap<String, String>) {
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or("").trim();
        if line.is_empty() || line.starts_with('-') {
            continue;
        }
        if let Some(i) = line.find(['=', '>', '<', '~', '!']) {
            let name = line[..i].trim().to_lowercase();
            let ver = line[i..].trim();
            if !name.is_empty() {
                out.insert(format!("pip:{name}"), ver.to_string());
            }
        }
    }
}

fn parse_go_mod(text: &str, out: &mut BTreeMap<String, String>) {
    let mut in_block = false;
    for line in text.lines() {
        let line = line.trim();
        if in_block {
            if line == ")" {
                in_block = false;
                continue;
            }
            let mut it = line.split_whitespace();
            if let (Some(n), Some(v)) = (it.next(), it.next()) {
                out.insert(format!("go:{n}"), v.to_string());
            }
        } else if line.starts_with("require (") {
            in_block = true;
        } else if let Some(rest) = line.strip_prefix("require ") {
            let mut it = rest.split_whitespace();
            if let (Some(n), Some(v)) = (it.next(), it.next()) {
                out.insert(format!("go:{n}"), v.to_string());
            }
        }
    }
}

/// Read every supported manifest at the top of `dir`.
pub fn read_manifest(repo: &str, dir: &Path) -> Manifest {
    let mut deps = BTreeMap::new();
    if let Some(t) = read_capped(&dir.join("package.json")) {
        parse_package_json(&t, &mut deps);
    }
    if let Some(t) = read_capped(&dir.join("Cargo.toml")) {
        parse_cargo_toml(&t, &mut deps);
    }
    if let Some(t) = read_capped(&dir.join("requirements.txt")) {
        parse_requirements(&t, &mut deps);
    }
    if let Some(t) = read_capped(&dir.join("go.mod")) {
        parse_go_mod(&t, &mut deps);
    }
    Manifest {
        repo: repo.to_string(),
        deps,
    }
}

/// Packages declared in two or more repos at different normalised versions.
/// Sorted by package name; versions in the order the manifests were given.
pub fn drift(manifests: &[Manifest]) -> Vec<Drift> {
    let mut by_pkg: BTreeMap<&str, Vec<VersionAt>> = BTreeMap::new();
    for m in manifests {
        for (pkg, ver) in &m.deps {
            by_pkg.entry(pkg).or_default().push(VersionAt {
                repo: m.repo.clone(),
                version: ver.clone(),
            });
        }
    }
    let mut out = Vec::new();
    for (pkg, versions) in by_pkg {
        if versions.len() < 2 {
            continue;
        }
        let norms: Vec<String> = versions.iter().map(|v| normalize(&v.version)).collect();
        if norms.iter().all(|n| n == &norms[0]) {
            continue;
        }
        let sig: Vec<String> = norms.iter().map(|n| significant(n)).collect();
        let kind = if sig.iter().all(|s| s == &sig[0]) {
            DriftKind::Minor
        } else {
            DriftKind::Major
        };
        out.push(Drift {
            package: pkg.to_string(),
            kind,
            versions,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caret_and_plain_agree() {
        assert_eq!(normalize("^18.2.0"), normalize("18.2.0"));
        assert_eq!(normalize(">=2.0, <3"), "2.0");
    }

    #[test]
    fn cargo_parses_all_dep_shapes() {
        let mut m = BTreeMap::new();
        parse_cargo_toml(
            "[dependencies]\nserde = \"1.0\"\nreqx = { version = \"0.5\", features = [\"a\"] }\nlocal = { path = \"../x\" }\n[dependencies.tokio]\nversion = \"1.2\"\n",
            &mut m,
        );
        assert_eq!(m["cargo:serde"], "1.0");
        assert_eq!(m["cargo:reqx"], "0.5");
        assert_eq!(m["cargo:tokio"], "1.2");
        assert!(!m.contains_key("cargo:local"));
    }
}
