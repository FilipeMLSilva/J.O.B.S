//! the sidecar's reader of J.O.B.S's one knowledge of languages
//! (`extension/src/knowledge/languages.json`, also read by the extension): which language a file is in,
//! whether it is a test or generated, and which folders are never read. The docs generator picks its
//! files with it and the structure extractor ([`crate::structure`]) chooses its rules by it.

use std::sync::OnceLock;

use serde::Deserialize;

const DATA: &str = include_str!("../data/languages.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Language {
    pub name: String,
    pub exts: Vec<String>,
    #[serde(default)]
    pub test_stems: Vec<String>,
    #[serde(default)]
    pub test_prefixes: Vec<String>,
    #[serde(default)]
    pub test_names: Vec<String>,
    #[serde(default)]
    pub test_suffixes: Vec<String>,
    #[serde(default)]
    pub generated: Vec<String>,
    #[serde(default)]
    pub doc_comment: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Knowledge {
    pub languages: Vec<Language>,
    pub test_dirs: Vec<String>,
    pub test_dir_suffixes: Vec<String>,
    pub test_paths: Vec<String>,
    pub ignored_dirs: Vec<String>,
    pub doc_exts: Vec<String>,
}

/// The shared knowledge, parsed once. The file ships inside the binary, so it is always there.
pub fn knowledge() -> &'static Knowledge {
    static K: OnceLock<Knowledge> = OnceLock::new();
    K.get_or_init(|| {
        serde_json::from_str(DATA).expect("languages.json is valid (a test parses it)")
    })
}

fn file_of(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn ext_of(file: &str) -> &str {
    file.rsplit_once('.').map_or("", |(_, e)| e)
}

fn stem_of(file: &str) -> &str {
    file.rsplit_once('.').map_or(file, |(s, _)| s)
}

/// The language of a file by its extension (case-insensitive), `None` for documents, data and config.
pub fn language_of(path: &str) -> Option<&'static Language> {
    let ext = ext_of(file_of(path)).to_ascii_lowercase();
    if ext.is_empty() {
        return None;
    }
    knowledge()
        .languages
        .iter()
        .find(|l| l.exts.iter().any(|e| e.eq_ignore_ascii_case(&ext)))
}

/// Every source extension J.O.B.S knows, lower case.
pub fn source_exts() -> Vec<String> {
    let mut v: Vec<String> = knowledge()
        .languages
        .iter()
        .flat_map(|l| l.exts.iter().map(|e| e.to_ascii_lowercase()))
        .collect();
    v.sort();
    v.dedup();
    v
}

/// A folder segment never read into: dependencies, build output, caches.
pub fn is_ignored_dir(name: &str) -> bool {
    knowledge().ignored_dirs.iter().any(|d| d == name)
}

/// Code a tool wrote (`.d.ts`, `.g.dart`, `_pb2.py`, `.Designer.cs`).
pub fn is_generated(path: &str) -> bool {
    let file = file_of(path);
    knowledge()
        .languages
        .iter()
        .any(|l| l.generated.iter().any(|g| file.ends_with(g.as_str())))
}

/// A test, a mock or a fixture, by its folder or its name, in any known language.
pub fn is_test(path: &str) -> bool {
    let k = knowledge();
    let norm = path.replace('\\', "/");
    let segs: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
    let (file, dirs) = match segs.split_last() {
        Some((f, d)) => (*f, d),
        None => return false,
    };
    if dirs.iter().any(|d| {
        k.test_dirs.iter().any(|t| t == d)
            || k.test_dir_suffixes
                .iter()
                .any(|s| d.ends_with(s.as_str()) && d.len() > s.len())
    }) {
        return true;
    }
    if k.test_paths
        .iter()
        .any(|p| norm.starts_with(p.as_str()) || norm.contains(&format!("/{p}")))
    {
        return true;
    }
    if k.languages
        .iter()
        .any(|l| l.test_suffixes.iter().any(|s| file.ends_with(s.as_str())))
    {
        return true;
    }
    let stem = stem_of(file);
    let lower = stem.to_ascii_lowercase();
    if lower.ends_with(".test") || lower.ends_with(".spec") {
        return true;
    }
    let Some(lang) = language_of(file) else {
        return false;
    };
    if lang.test_names.iter().any(|n| n == file) {
        return true;
    }
    let before = |len: usize| {
        stem.as_bytes()
            .get(stem.len().wrapping_sub(len + 1))
            .copied()
    };
    if lang.test_stems.iter().any(|s| {
        stem.len() > s.len()
            && stem.ends_with(s.as_str())
            && (s.len() > 2
                || before(s.len()).is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
    }) {
        return true;
    }
    lang.test_prefixes.iter().any(|p| {
        stem.len() > p.len()
            && stem.starts_with(p.as_str())
            && (!p.ends_with(|c: char| c.is_ascii_alphabetic())
                || stem.as_bytes()[p.len()].is_ascii_uppercase())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shared_file_parses_and_names_the_languages() {
        assert!(knowledge().languages.len() >= 30);
        assert_eq!(
            language_of("app/src/main/kotlin/a/Offer.kt").unwrap().name,
            "Kotlin"
        );
        assert_eq!(language_of("lib/a.ex").unwrap().name, "Elixir");
        assert!(language_of("README.md").is_none());
        assert!(source_exts().contains(&"swift".to_string()));
    }

    #[test]
    fn tests_and_generated_files_in_any_language() {
        for t in [
            "src/a.test.ts",
            "pkg/a_test.go",
            "tests/test_a.py",
            "src/test/java/a/OfferServiceTest.java",
            "app/src/androidTest/a/B.kt",
            "spec/models/user_spec.rb",
            "MyAppTests/LoginTests.swift",
            "test/widget_test.dart",
            "t/basic.t",
            "src/AuditIT.java",
            "src/TestUtils.java",
        ] {
            assert!(is_test(t), "{t}");
        }
        for s in [
            "src/Testimonial.java",
            "src/PROFIT.java",
            "src/offer.ts",
            "lib/user.rb",
        ] {
            assert!(!is_test(s), "{s}");
        }
        assert!(is_generated("lib/a.g.dart"));
        assert!(is_generated("src/types.d.ts"));
        assert!(!is_generated("src/a.ts"));
        assert!(
            is_ignored_dir("node_modules")
                && is_ignored_dir(".dart_tool")
                && !is_ignored_dir("src")
        );
    }

    /// The copy this crate embeds is the extension's file, byte for byte (build.rs refreshes it in the workspace).
    #[test]
    fn crate_copy_is_the_extensions() {
        let ext = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../extension/src/knowledge/languages.json");
        if let Ok(theirs) = std::fs::read_to_string(&ext) {
            assert_eq!(
                theirs,
                super::DATA,
                "run `cargo build -p jobs-docs` to refresh data/languages.json"
            );
        }
    }
}
