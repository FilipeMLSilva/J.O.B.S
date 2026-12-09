//!the ecosystems a repository's root manifests name, beyond the ones `probe.rs` and
//! `stack.rs` read in detail (Node, Rust, Python, Go, Maven, Gradle, .NET). One table for both: the repo profile's languages and its
//! test command, and the roster's stack signature. A manifest counts only when it means that ecosystem (a Gemfile that only holds
//! fastlane or CocoaPods does not make a React Native app a Ruby project).

use std::fs;
use std::path::Path;

pub struct Ecosystem {
    /// The stack signature token (`dart`, `elixir`).
    pub token: &'static str,
    pub language: &'static str,
    /// The file that gave it away.
    pub evidence: String,
    /// The language's own test command, when it has one that needs nothing else.
    pub test: Option<&'static str>,
}

fn read(dir: &Path, name: &str) -> String {
    let p = dir.join(name);
    match fs::metadata(&p) {
        Ok(m) if m.is_file() && m.len() <= 1_000_000 => fs::read_to_string(p).unwrap_or_default(),
        _ => String::new(),
    }
}

/// The ecosystems of the repository at `dir`, in a stable order.
pub fn ecosystems(dir: &Path) -> Vec<Ecosystem> {
    let names: Vec<String> = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    let has = |n: &str| names.iter().any(|x| x == n);
    let ends = |s: &str| names.iter().find(|x| x.ends_with(s)).cloned();
    let mut out = Vec::new();
    let mut add = |token, language, evidence: String, test| {
        out.push(Ecosystem {
            token,
            language,
            evidence,
            test,
        })
    };
    if has("pubspec.yaml") {
        let flutter = read(dir, "pubspec.yaml").contains("flutter");
        add(
            "dart",
            "Dart",
            "pubspec.yaml".into(),
            Some(if flutter { "flutter test" } else { "dart test" }),
        );
    }
    if has("Package.swift") {
        add("swift", "Swift", "Package.swift".into(), Some("swift test"));
    }
    let gemfile = read(dir, "Gemfile");
    if let Some(spec) = ends(".gemspec") {
        add("ruby", "Ruby", spec, None);
    } else if [
        "rails", "rspec", "sinatra", "rack", "hanami", "minitest", "jekyll",
    ]
    .iter()
    .any(|g| gemfile.contains(&format!("'{g}")) || gemfile.contains(&format!("\"{g}")))
    {
        add("ruby", "Ruby", "Gemfile".into(), None);
    }
    if has("composer.json") {
        add("php", "PHP", "composer.json".into(), None);
    }
    if has("mix.exs") {
        add("elixir", "Elixir", "mix.exs".into(), Some("mix test"));
    }
    if has("rebar.config") {
        add(
            "erlang",
            "Erlang",
            "rebar.config".into(),
            Some("rebar3 eunit"),
        );
    }
    if has("build.sbt") {
        add("scala", "Scala", "build.sbt".into(), Some("sbt test"));
    }
    if has("project.clj") || has("deps.edn") {
        add(
            "clojure",
            "Clojure",
            if has("project.clj") {
                "project.clj"
            } else {
                "deps.edn"
            }
            .into(),
            if has("project.clj") {
                Some("lein test")
            } else {
                None
            },
        );
    }
    if has("stack.yaml") {
        add(
            "haskell",
            "Haskell",
            "stack.yaml".into(),
            Some("stack test"),
        );
    } else if let Some(c) =
        ends(".cabal").or_else(|| has("cabal.project").then(|| "cabal.project".to_string()))
    {
        add("haskell", "Haskell", c, Some("cabal test"));
    }
    if has("dune-project") {
        add("ocaml", "OCaml", "dune-project".into(), Some("dune test"));
    }
    if has("build.zig") {
        add("zig", "Zig", "build.zig".into(), Some("zig build test"));
    }
    if let Some(n) = ends(".nimble") {
        add("nim", "Nim", n, Some("nimble test"));
    }
    if has("Project.toml") && (dir.join("src").is_dir() || has("Manifest.toml")) {
        add("julia", "Julia", "Project.toml".into(), None);
    }
    if has("DESCRIPTION") && has("NAMESPACE") {
        add("r", "R", "DESCRIPTION".into(), None);
    }
    if has("CMakeLists.txt") || has("meson.build") {
        add(
            "cpp",
            "C/C++",
            if has("CMakeLists.txt") {
                "CMakeLists.txt"
            } else {
                "meson.build"
            }
            .into(),
            None,
        );
    }
    if let Some(tf) = ends(".tf") {
        add("terraform", "Terraform", tf, None);
    }
    if has("deno.json") || has("deno.jsonc") {
        add("deno", "TypeScript", "deno.json".into(), Some("deno test"));
    }
    if has("foundry.toml") || names.iter().any(|n| n.starts_with("hardhat.config.")) {
        add(
            "solidity",
            "Solidity",
            if has("foundry.toml") {
                "foundry.toml".into()
            } else {
                "hardhat.config".into()
            },
            None,
        );
    }
    if let Some(r) = ends(".rockspec") {
        add("lua", "Lua", r, None);
    }
    if has("cpanfile") || has("Makefile.PL") {
        add(
            "perl",
            "Perl",
            if has("cpanfile") {
                "cpanfile"
            } else {
                "Makefile.PL"
            }
            .into(),
            Some("prove -lr t"),
        );
    }
    out
}
