//! No-network lint: the extension and every Rust crate may only ever reach
//! outward through `vscode.lm` (the editor's own model API — explicitly
//! allow-listed by simply never appearing in any banned list below), `gh`,
//! and pinned `uvx` MCP servers spawned as subprocesses. Direct network
//! access from either side is denied, with sanctioned exemptions, each for ONE file and nothing else (the agent-host unix socket client and the loopback-only `fetch` helper, added 2.5.6, are named below):
//! the local IPC transport (`node:net`, no network use allowed) and, from 2.0.0, J.O.B.S's own HTTPS client
//! for GitHub (and, in a later stage, Jira): `extension/src/github/http.ts` may import `node:http`, `node:https`
//! and `node:tls`. Every other module, and every other banned module in that file (`net`, `dgram`, `undici`,
//! `axios`, `ws`) and every banned global (`fetch`, `XMLHttpRequest`, `WebSocket`), stays denied.
//!
//! Three checks:
//! - TS import/require specifiers against a banned Node/browser module list.
//! - TS banned globals (`fetch`, `XMLHttpRequest`, `WebSocket`).
//! - Rust banned path/crate identifiers (`reqwest`, `hyper`, `ureq`,
//!   `std::net`, `tokio::net`), scanned with comments *and* string literals
//!   blanked out first — otherwise this file's own banned-identifier lists,
//!   which are Rust string literals containing the word "reqwest", would
//!   fail the build they're written to protect.
//! - Every `Cargo.toml` in the workspace, for `reqwest`/`hyper`/`ureq` as a
//!   declared dependency (either `name = "..."` or `[dependencies.name]`).

use std::fs;
use std::path::{Path, PathBuf};

use crate::fs_walk::{collect_files, relativize};
use crate::text_scan::{
    find_word_boundary_matches, line_of, strip_comments, strip_comments_and_strings,
};
use crate::Violation;

const CHECK_NAME: &str = "no-network";

const BANNED_TS_MODULES: &[&str] = &[
    "http", "https", "net", "tls", "dgram", "undici", "axios", "ws",
];

/// Local-only transport for cross-window sidecar sharing; exempt from the `net` module ban and nothing else.
const LOCAL_IPC_FILE: &str = "extension/src/sidecarTransport.ts";

/// J.O.B.S's one network module: the shared HTTP layer of its GitHub (and later Jira) client. Exempt from the
/// `http`, `https` and `tls` bans only. Every request leaves through it, so the proxy, the timeouts and the "no token in a
/// message" rules live in one place.
pub const HTTP_CLIENT_FILE: &str = "extension/src/github/http.ts";
const HTTP_CLIENT_MODULES: &[&str] = &["node:http", "node:https", "node:tls"];

/// The WebSocket JSON-RPC client over VS Code's agent host, a per-user UNIX SOCKET (`httpRequest({ socketPath })`, never a host or port).
/// Exempt from the `node:http` and `node:net` bans only, and only while the file shows no sign of leaving the machine (see `agent_host_reach_signs`).
pub const AGENT_HOST_FILE: &str = "extension/src/chats/agentHost.ts";
const AGENT_HOST_MODULES: &[&str] = &["node:http", "node:net"];

/// The one file allowed the `fetch` global. It asks a loopback address whether anything answers (a dev server, a container, a recipe's
/// `wait`) and refuses every other address before any request (`isLoopbackUrl`). Exempt from the `fetch` ban only, and only while the file
/// holds no `http(s)://` literal whose host is not loopback.
pub const LOCAL_HTTP_FILE: &str = "extension/src/net/localHttp.ts";

const BANNED_TS_GLOBALS: &[&str] = &["fetch", "XMLHttpRequest", "WebSocket"];

/// Rust path/crate identifiers that must never appear as live code (as
/// opposed to sitting in a doc comment or a string literal describing them).
pub const BANNED_RUST_IDENTIFIERS: &[&str] =
    &["reqwest", "hyper", "ureq", "std::net", "tokio::net"];

/// Crate names that must never appear as a dependency in any `Cargo.toml`.
pub const BANNED_RUST_CRATES: &[&str] = &["reqwest", "hyper", "ureq"];

/// Run every no-network check across the workspace rooted at `root`: the TS
/// extension source, every crate's Rust source, and every `Cargo.toml`.
pub fn lint_workspace(root: &Path) -> Vec<Violation> {
    let mut violations = Vec::new();
    violations.extend(lint_typescript(root));
    violations.extend(lint_rust(root));
    violations.extend(lint_cargo_manifests(root));
    violations
}

fn lint_typescript(root: &Path) -> Vec<Violation> {
    let ts_src = root.join("extension").join("src");
    let mut files = Vec::new();
    collect_files(
        &ts_src,
        &|p| {
            p.extension().and_then(|e| e.to_str()) == Some("ts")
                && !p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .contains(".test.")
        },
        &mut files,
    );
    files.sort();

    let mut violations = Vec::new();
    for file in files {
        let Ok(source) = fs::read_to_string(&file) else {
            continue;
        };
        violations.extend(scan_ts_file(&relativize(root, &file), &source));
    }
    violations
}

/// `scan_ts_source`, plus the one sanctioned exemption: LOCAL_IPC_FILE may import `node:net` only while its code
/// (comments stripped) has no sign of reaching a network: host/port options, IP literals, `createConnection`,
/// `Socket(`, or `connect(` with a numeric or string first argument. Otherwise the ban stands, with a reason.
pub fn scan_ts_file(file_label: &Path, source: &str) -> Vec<Violation> {
    let mut found = scan_ts_source(file_label, source);
    let label = file_label.to_string_lossy().replace('\\', "/");
    if label == HTTP_CLIENT_FILE {
        found.retain(|v| {
            !HTTP_CLIENT_MODULES
                .iter()
                .any(|m| v.detail == format!("imports banned module '{m}'"))
        });
        return found;
    }
    if label == AGENT_HOST_FILE {
        let reasons = agent_host_reach_signs(&strip_comments(source));
        let exempt = |v: &Violation| {
            AGENT_HOST_MODULES
                .iter()
                .any(|m| v.detail == format!("imports banned module '{m}'"))
        };
        if reasons.is_empty() {
            found.retain(|v| !exempt(v));
        } else {
            for v in found.iter_mut().filter(|v| exempt(v)) {
                v.detail = format!(
                    "{}; the agent-host exemption does not apply because the file shows network use: {}",
                    v.detail,
                    reasons.join(", ")
                );
            }
        }
        return found;
    }
    if label == LOCAL_HTTP_FILE {
        let reasons = remote_url_literals(&strip_comments(source));
        let exempt = |v: &Violation| v.detail == "uses banned identifier 'fetch'";
        if reasons.is_empty() {
            found.retain(|v| !exempt(v));
        } else {
            for v in found.iter_mut().filter(|v| exempt(v)) {
                v.detail = format!(
                    "{}; the local-http exemption does not apply because the file holds a URL that is not this machine: {}",
                    v.detail,
                    reasons.join(", ")
                );
            }
        }
        return found;
    }
    if label != LOCAL_IPC_FILE {
        return found;
    }
    let reasons = network_reach_signs(&strip_comments(source));
    if reasons.is_empty() {
        found.retain(|v| !v.detail.contains("banned module 'node:net'"));
    } else {
        for v in found
            .iter_mut()
            .filter(|v| v.detail.contains("banned module 'node:net'"))
        {
            v.detail = format!(
                "{}; the local-IPC exemption does not apply because the file shows network use: {}",
                v.detail,
                reasons.join(", ")
            );
        }
    }
    found
}

/// What in the agent-host client shows a reach beyond its unix socket: an `httpRequest(` or `request(` call that does not pass `socketPath`,
/// a `host:` / `hostname:` / `port:` option, or an `http://`, `https://`, `ws://` or `wss://` literal. Run on comment-stripped code.
fn agent_host_reach_signs(code: &str) -> Vec<String> {
    let mut reasons = Vec::new();
    for name in ["httpRequest", "request"] {
        for pos in find_word_boundary_matches(code, name) {
            // `client.request(...)` is a method of another object (the JSON-RPC client), not the http call
            if code[..pos].trim_end().ends_with('.') {
                continue;
            }
            let rest = &code[pos + name.len()..];
            let Some(args) = rest.trim_start().strip_prefix('(') else {
                continue;
            };
            let mut depth = 1usize;
            let mut end = args.len();
            for (i, c) in args.char_indices() {
                match c {
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth == 0 {
                            end = i;
                            break;
                        }
                    }
                    _ => {}
                }
            }
            if find_word_boundary_matches(&args[..end], "socketPath").is_empty() {
                reasons.push(format!("{name}() without socketPath"));
            }
        }
    }
    for word in ["host", "hostname", "port"] {
        for pos in find_word_boundary_matches(code, word) {
            if code[pos + word.len()..].trim_start().starts_with(':') {
                reasons.push(format!("a '{word}:' option"));
                break;
            }
        }
    }
    for scheme in ["http://", "https://", "ws://", "wss://"] {
        if code.contains(scheme) {
            reasons.push(format!("a '{scheme}' literal"));
        }
    }
    reasons
}

/// Every `http://` / `https://` literal in `code` whose host is not loopback (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`; no userinfo).
fn remote_url_literals(code: &str) -> Vec<String> {
    let mut out = Vec::new();
    for scheme in ["http://", "https://"] {
        let mut from = 0;
        while let Some(rel) = code[from..].find(scheme) {
            let start = from + rel + scheme.len();
            let authority: String = code[start..]
                .chars()
                .take_while(|c| !matches!(c, '/' | '?' | '#' | '\'' | '"' | '`') && !c.is_whitespace())
                .collect();
            let host = if authority.starts_with('[') {
                authority.split(']').next().map(|h| format!("{h}]")).unwrap_or_default()
            } else {
                authority.split(':').next().unwrap_or("").to_string()
            };
            let loopback = !authority.contains('@')
                && matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0");
            if !loopback {
                out.push(format!("'{scheme}{authority}'"));
            }
            from = start;
        }
    }
    out
}

fn network_reach_signs(code: &str) -> Vec<String> {
    let mut reasons = Vec::new();
    for word in ["port", "host", "localhost", "createConnection", "Socket"] {
        if !find_word_boundary_matches(code, word).is_empty() {
            reasons.push(format!("'{word}'"));
        }
    }
    let bytes = code.as_bytes();
    // IPv4 literal: digits.digits.digits.digits
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit()
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'.'))
        {
            let mut j = i;
            let mut groups = 0;
            loop {
                let st = j;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                if j == st {
                    break;
                }
                groups += 1;
                if groups == 4 || j >= bytes.len() || bytes[j] != b'.' {
                    break;
                }
                j += 1;
            }
            if groups == 4 {
                reasons.push("an IPv4 literal".to_string());
                break;
            }
            i = j.max(i + 1);
        } else {
            i += 1;
        }
    }
    if code.contains("::") {
        reasons.push("an IPv6 literal".to_string());
    }
    for pos in find_word_boundary_matches(code, "connect") {
        let rest = code[pos + "connect".len()..].trim_start();
        if let Some(arg) = rest.strip_prefix('(') {
            let first = arg.trim_start().chars().next();
            if matches!(first, Some(c) if c.is_ascii_digit() || c == '\'' || c == '"' || c == '`') {
                reasons.push("connect() with a numeric or string argument".to_string());
                break;
            }
        }
    }
    reasons
}

fn lint_rust(root: &Path) -> Vec<Violation> {
    let mut violations = Vec::new();
    for src_dir in crate_src_dirs(root) {
        let mut files = Vec::new();
        collect_files(
            &src_dir,
            &|p| p.extension().and_then(|e| e.to_str()) == Some("rs"),
            &mut files,
        );
        files.sort();
        for file in files {
            let Ok(source) = fs::read_to_string(&file) else {
                continue;
            };
            violations.extend(scan_rust_source(&relativize(root, &file), &source));
        }
    }
    violations
}

fn lint_cargo_manifests(root: &Path) -> Vec<Violation> {
    let mut manifests = Vec::new();
    collect_files(
        root,
        &|p| p.file_name().and_then(|n| n.to_str()) == Some("Cargo.toml"),
        &mut manifests,
    );
    manifests.sort();

    let mut violations = Vec::new();
    for manifest in manifests {
        let Ok(source) = fs::read_to_string(&manifest) else {
            continue;
        };
        violations.extend(scan_cargo_toml(&relativize(root, &manifest), &source));
    }
    violations
}

/// Every workspace member's `src` directory, read from the root
/// `Cargo.toml`'s `members = [...]` array. A crude TOML read (this project's
/// workspace manifest is hand-written and small), not a general parser.
fn crate_src_dirs(root: &Path) -> Vec<PathBuf> {
    let Ok(text) = fs::read_to_string(root.join("Cargo.toml")) else {
        return Vec::new();
    };
    let Some(members_at) = text.find("members") else {
        return Vec::new();
    };
    let Some(open_rel) = text[members_at..].find('[') else {
        return Vec::new();
    };
    let open = members_at + open_rel;
    let Some(close_rel) = text[open..].find(']') else {
        return Vec::new();
    };
    let body = &text[open + 1..open + close_rel];

    body.split(',')
        .map(|entry| entry.trim().trim_matches('"').trim_matches('\''))
        .filter(|name| !name.is_empty())
        .map(|name| root.join(name).join("src"))
        .collect()
}

/// Scan one TypeScript source file's contents for banned module imports and
/// banned globals. `file_label` is only used to stamp the resulting
/// `Violation`s, so callers can pass a relative path, an absolute path, or a
/// synthetic label (fixtures / tests) freely.
pub fn scan_ts_source(file_label: &Path, source: &str) -> Vec<Violation> {
    let mut violations = Vec::new();

    let no_comments = strip_comments(source);
    for (line, module) in extract_ts_module_specifiers(&no_comments) {
        let normalized = module.strip_prefix("node:").unwrap_or(&module);
        let head = normalized.split('/').next().unwrap_or(normalized);
        if BANNED_TS_MODULES.contains(&head) {
            violations.push(Violation {
                file: file_label.to_path_buf(),
                line,
                check: CHECK_NAME,
                detail: format!("imports banned module '{module}'"),
            });
        }
    }

    let clean = strip_comments_and_strings(source);
    for ident in BANNED_TS_GLOBALS {
        for pos in find_word_boundary_matches(&clean, ident) {
            if is_object_key_or_shorthand(&clean, pos, ident.len()) {
                continue;
            }
            violations.push(Violation {
                file: file_label.to_path_buf(),
                line: line_of(&clean, pos),
                check: CHECK_NAME,
                detail: format!("uses banned identifier '{ident}'"),
            });
        }
    }

    violations
}

/// True when the identifier at `pos` is an object-literal property key (`{ fetch: 'x' }`, `fetch: 'x'` on its own
/// line) or a shorthand property (`{ fetch }`): a name, not a call or a reference to the global. A ternary
/// (`ok ? fetch : x`) and `case fetch:` do not qualify, because the token before them is neither `{` nor `,`.
fn is_object_key_or_shorthand(clean: &str, pos: usize, len: usize) -> bool {
    let prev = clean[..pos].trim_end().chars().next_back();
    let next = clean[pos + len..].trim_start().chars().next();
    let key_position = matches!(prev, None | Some('{') | Some(','));
    match next {
        // `key:` but never `::` (a path separator)
        Some(':') => key_position && !clean[pos + len..].trim_start().starts_with("::"),
        // `{ fetch }` / `{ a, fetch }` / `{ fetch, b }`
        Some('}') => matches!(prev, Some('{') | Some(',')),
        Some(',') => matches!(prev, Some('{')),
        _ => false,
    }
}

/// Pull `(line, module_specifier)` out of `import ... from '<mod>'`,
/// `import '<mod>'`, `require('<mod>')` and `import('<mod>')` — run on
/// comment-stripped (but not string-stripped) source, since the specifier
/// itself lives inside the quotes we're looking past.
fn extract_ts_module_specifiers(source: &str) -> Vec<(usize, String)> {
    const MARKERS: &[&str] = &[
        "from '",
        "from \"",
        "import '",
        "import \"",
        "require('",
        "require(\"",
        "import('",
        "import(\"",
    ];

    let mut results = Vec::new();
    for marker in MARKERS {
        let quote = marker.chars().last().expect("marker ends in a quote char");
        let mut start = 0;
        while let Some(pos) = source[start..].find(marker) {
            let abs = start + pos;
            let content_start = abs + marker.len();
            if let Some(end_rel) = source[content_start..].find(quote) {
                let module = &source[content_start..content_start + end_rel];
                results.push((line_of(source, abs), module.to_string()));
                start = content_start + end_rel + 1;
            } else {
                start = content_start;
            }
        }
    }
    results
}

/// Scan one Rust source file's contents for banned path/crate identifiers.
/// Runs on the comments-*and*-strings-stripped source deliberately (see the
/// module doc): this crate's own banned-identifier lists are string literals
/// containing these exact words.
pub fn scan_rust_source(file_label: &Path, source: &str) -> Vec<Violation> {
    let clean = strip_comments_and_strings(source);
    let mut violations = Vec::new();
    for ident in BANNED_RUST_IDENTIFIERS {
        for pos in find_word_boundary_matches(&clean, ident) {
            violations.push(Violation {
                file: file_label.to_path_buf(),
                line: line_of(&clean, pos),
                check: CHECK_NAME,
                detail: format!("uses banned identifier '{ident}'"),
            });
        }
    }
    violations
}

/// Scan one `Cargo.toml`'s contents for a banned crate declared as a
/// dependency, in either `name = "..."` / `name = { ... }` form or
/// `[dependencies.name]` table form. Comment lines (`#...`) are skipped.
pub fn scan_cargo_toml(file_label: &Path, source: &str) -> Vec<Violation> {
    let mut violations = Vec::new();

    for (idx, line) in source.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        if let Some(stripped) = trimmed.strip_prefix('[') {
            if let Some(table) = stripped.strip_suffix(']') {
                if let Some(last) = table.rsplit('.').next() {
                    if BANNED_RUST_CRATES.contains(&last) {
                        violations.push(Violation {
                            file: file_label.to_path_buf(),
                            line: idx + 1,
                            check: CHECK_NAME,
                            detail: format!("depends on banned crate '{last}'"),
                        });
                    }
                }
            }
            continue;
        }

        if let Some(eq_pos) = trimmed.find('=') {
            let name = trimmed[..eq_pos]
                .trim()
                .trim_matches('"')
                .trim_matches('\'');
            if BANNED_RUST_CRATES.contains(&name) {
                violations.push(Violation {
                    file: file_label.to_path_buf(),
                    line: idx + 1,
                    check: CHECK_NAME,
                    detail: format!("depends on banned crate '{name}'"),
                });
            }
        }
    }

    violations
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn label() -> &'static Path {
        Path::new("fixture.ts")
    }

    fn rust_label() -> &'static Path {
        Path::new("fixture.rs")
    }

    const IPC: &str = "extension/src/sidecarTransport.ts";

    #[test]
    fn local_ipc_exemption_passes_the_real_file() {
        let src = include_str!("../../extension/src/sidecarTransport.ts");
        assert!(scan_ts_file(Path::new(IPC), src).is_empty());
    }

    #[test]
    fn local_ipc_exemption_is_lost_on_network_use() {
        for bad in [
            "net.connect({ port: 443, host: 'x' })",
            "net.connect(80, 'example.invalid')",
            "net.connect('1.2.3.4')",
            "net.createConnection(1)",
            "net.connect({ path: p }); const a = '::1';",
        ] {
            let src = format!(
                "import * as net from 'node:net';
{bad};"
            );
            let v = scan_ts_file(Path::new(IPC), &src);
            assert!(
                v.iter()
                    .any(|v| v.detail.contains("banned module 'node:net'")
                        && v.detail.contains("exemption does not apply")),
                "{bad}: {v:?}"
            );
        }
    }

    const HTTP: &str = "extension/src/github/http.ts";

    #[test]
    fn the_http_client_may_import_http_https_and_tls_and_only_there() {
        let src = "import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';";
        assert!(scan_ts_file(Path::new(HTTP), src).is_empty());
        for other in [
            "extension/src/other.ts",
            "extension/src/github/client.ts",
            "extension/src/github/http.test.ts.ts",
            "extension/src/viewers/github/http.ts",
        ] {
            let v = scan_ts_file(Path::new(other), src);
            assert_eq!(v.len(), 3, "{other}: {v:?}");
        }
    }

    #[test]
    fn the_http_client_exemption_covers_nothing_else() {
        for bad in [
            "import * as net from 'node:net';",
            "import * as dgram from 'node:dgram';",
            "import axios from 'axios';",
            "import WebSocket from 'ws';",
            "import { request } from 'undici';",
            "const r = fetch('https://x.invalid');",
            "const s = new WebSocket('wss://x.invalid');",
            "const x = new XMLHttpRequest();",
        ] {
            let src = format!("import * as https from 'node:https';\n{bad}");
            let v = scan_ts_file(Path::new(HTTP), &src);
            assert!(
                !v.is_empty() && v.iter().all(|x| !x.detail.contains("node:https")),
                "{bad}: {v:?}"
            );
        }
    }

    #[test]
    fn the_real_http_client_passes_the_lint() {
        let src = include_str!("../../extension/src/github/http.ts");
        assert!(scan_ts_file(Path::new(HTTP), src).is_empty());
    }

    const AGENT: &str = "extension/src/chats/agentHost.ts";
    const AGENT_IMPORTS: &str = "import { request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
";

    #[test]
    fn the_agent_host_exemption_passes_the_real_file() {
        let src = include_str!("../../extension/src/chats/agentHost.ts");
        assert!(scan_ts_file(Path::new(AGENT), src).is_empty());
    }

    #[test]
    fn the_agent_host_exemption_is_lost_on_network_use() {
        for bad in [
            "const r = httpRequest({ socketPath: p, host: 'example.com' });",
            "const r = httpRequest({ socketPath: p, hostname: 'x' });",
            "const r = httpRequest({ socketPath: p, port: 80 });",
            "const r = httpRequest({ path: '/' });",
            "const r = request({ path: '/' });",
            "const r = httpRequest({ socketPath: p }); const u = 'http://x.invalid';",
            "const r = httpRequest({ socketPath: p }); const u = 'https://x.invalid';",
            "const r = httpRequest({ socketPath: p }); const u = 'ws://x.invalid';",
        ] {
            let src = format!("{AGENT_IMPORTS}{bad}");
            let v = scan_ts_file(Path::new(AGENT), &src);
            for m in ["node:http", "node:net"] {
                assert!(
                    v.iter().any(|v| v.detail.contains(&format!("banned module '{m}'"))
                        && v.detail.contains("agent-host exemption does not apply")),
                    "{bad}: {v:?}"
                );
            }
        }
        // a JSON-RPC client's own `.request(` is not the http call
        let ok = format!("{AGENT_IMPORTS}const r = httpRequest({{ socketPath: p }}); await c.request('x', {{}});");
        assert!(scan_ts_file(Path::new(AGENT), &ok).is_empty());
    }

    #[test]
    fn the_agent_host_exemption_covers_no_other_file() {
        let src = format!("{AGENT_IMPORTS}const r = httpRequest({{ socketPath: p }});");
        assert!(scan_ts_file(Path::new(AGENT), &src).is_empty());
        for other in [
            "extension/src/other.ts",
            "extension/src/chats/agentHost.test.ts.ts",
            "extension/src/viewers/chats/agentHost.ts",
        ] {
            let v = scan_ts_file(Path::new(other), &src);
            assert_eq!(v.len(), 2, "{other}: {v:?}");
        }
    }

    const LOCAL_HTTP: &str = "extension/src/net/localHttp.ts";

    #[test]
    fn the_local_http_exemption_passes_the_real_file() {
        let src = include_str!("../../extension/src/net/localHttp.ts");
        assert!(scan_ts_file(Path::new(LOCAL_HTTP), src).is_empty());
    }

    #[test]
    fn the_local_http_exemption_is_lost_on_a_remote_url_and_covers_only_fetch() {
        for ok in ["const a = 'http://localhost:3000/';", "const a = `http://127.0.0.1/x`;", "const a = 'https://[::1]:80/';"] {
            let src = format!("{ok}\nfetch(a);");
            assert!(scan_ts_file(Path::new(LOCAL_HTTP), &src).is_empty(), "{ok}");
        }
        for bad in ["const a = 'https://example.com/';", "const a = 'http://127.0.0.1@evil.com/';", "const a = 'http://localhost.evil.com/';", "const a = `http://${host}/`;"] {
            let src = format!("{bad}\nfetch(a);");
            let v = scan_ts_file(Path::new(LOCAL_HTTP), &src);
            assert!(
                v.iter().any(|v| v.detail.contains("banned identifier 'fetch'")
                    && v.detail.contains("local-http exemption does not apply")),
                "{bad}: {v:?}"
            );
        }
        // the other bans stay
        let v = scan_ts_file(Path::new(LOCAL_HTTP), "import * as http from 'node:http';\nnew WebSocket(u);");
        assert_eq!(v.len(), 2, "{v:?}");
    }

    #[test]
    fn the_local_http_exemption_covers_no_other_file() {
        for other in [
            "extension/src/other.ts",
            "extension/src/net/localHttp.test.ts.ts",
            "extension/src/devagent/net/localHttp.ts",
        ] {
            let v = scan_ts_file(Path::new(other), "fetch('http://localhost/');");
            assert_eq!(v.len(), 1, "{other}: {v:?}");
        }
    }

    #[test]
    fn node_net_in_any_other_file_still_fails() {
        let src = "import * as net from 'node:net';
net.connect({ path: p });";
        let v = scan_ts_file(Path::new("extension/src/other.ts"), src);
        assert!(v
            .iter()
            .any(|v| v.detail.contains("banned module 'node:net'")));
    }

    #[test]
    fn ts_import_of_banned_module_is_flagged() {
        let src = "import http from 'http';\nhttp.get('http://example.invalid');";
        let violations = scan_ts_source(label(), src);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("banned module 'http'")));
    }

    #[test]
    fn ts_node_prefixed_import_is_flagged() {
        let src = "import { request } from 'node:https';";
        let violations = scan_ts_source(label(), src);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("banned module 'node:https'")));
    }

    #[test]
    fn ts_fetch_call_is_flagged() {
        let src = "export async function go() { return fetch('https://example.com'); }";
        let violations = scan_ts_source(label(), src);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("banned identifier 'fetch'")));
    }

    fn fetch_hits(src: &str) -> usize {
        scan_ts_source(label(), src)
            .iter()
            .filter(|v| v.detail.contains("banned identifier 'fetch'"))
            .count()
    }

    #[test]
    fn ts_fetch_call_shapes_are_still_flagged() {
        assert_eq!(fetch_hits("fetch(x)"), 1);
        assert_eq!(fetch_hits("fetch (x)"), 1);
        assert_eq!(fetch_hits("obj.fetch(x)"), 1);
        assert_eq!(fetch_hits("async function f() { await fetch(u); }"), 1);
        assert_eq!(fetch_hits("const f = fetch;"), 1);
        assert_eq!(fetch_hits("const v = ok ? fetch : other;"), 1);
        assert_eq!(fetch_hits("switch (k) { case fetch: break; }"), 1);
    }

    #[test]
    fn ts_fetch_as_an_object_key_is_not_flagged() {
        assert_eq!(fetch_hits("const a = { fetch: 'x' };"), 0);
        assert_eq!(fetch_hits("fetch: 'research'"), 0);
        assert_eq!(
            fetch_hits(
                "const a = {
  fetch: 'research',
  plan: 'p',
};"
            ),
            0
        );
        assert_eq!(fetch_hits("const a = { plan: 'p', fetch : 'x' };"), 0);
        assert_eq!(fetch_hits("const a = { fetch };"), 0);
        assert_eq!(fetch_hits("const a = { plan, fetch };"), 0);
        // a key does not hide a real call on the same line
        assert_eq!(fetch_hits("const a = { fetch: fetch(u) };"), 1);
    }

    #[test]
    fn ts_vscode_lm_is_allowed() {
        let src = "const reply = await vscode.lm.sendRequest(messages, {}, token);";
        assert!(scan_ts_source(label(), src).is_empty());
    }

    #[test]
    fn ts_word_in_comment_is_not_flagged() {
        let src = "// we must never call fetch() here\nexport function ok() {}";
        assert!(scan_ts_source(label(), src).is_empty());
    }

    #[test]
    fn ts_word_in_string_literal_is_not_flagged() {
        let src = "const msg = \"please don't fetch data\";";
        assert!(scan_ts_source(label(), src).is_empty());
    }

    #[test]
    fn ts_unrelated_import_is_not_flagged() {
        let src =
            "import * as vscode from 'vscode';\nimport { formatStatusMessage } from './status.js';";
        assert!(scan_ts_source(label(), src).is_empty());
    }

    #[test]
    fn rust_reqwest_identifier_is_flagged() {
        let src = "fn go() { let _ = reqwest::blocking::get(\"http://x\"); }";
        let violations = scan_rust_source(rust_label(), src);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("banned identifier 'reqwest'")));
    }

    #[test]
    fn rust_std_net_is_flagged() {
        let src = "use std::net::TcpStream;";
        let violations = scan_rust_source(rust_label(), src);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("banned identifier 'std::net'")));
    }

    #[test]
    fn rust_word_in_string_literal_is_not_flagged() {
        // This is the self-referential case: a banned-identifier list is
        // itself a Rust string literal containing these words.
        let src = "const BANNED: &[&str] = &[\"reqwest\", \"hyper\", \"ureq\"];";
        assert!(scan_rust_source(rust_label(), src).is_empty());
    }

    #[test]
    fn rust_word_in_doc_comment_is_not_flagged() {
        let src = "//! denies fetch, reqwest, hyper and ureq\nfn main() {}";
        assert!(scan_rust_source(rust_label(), src).is_empty());
    }

    #[test]
    fn rust_hyperlink_is_not_a_false_positive() {
        let src = "// see the hyperlink in the README";
        assert!(scan_rust_source(rust_label(), src).is_empty());
    }

    #[test]
    fn cargo_toml_inline_dependency_is_flagged() {
        let src = "[package]\nname = \"x\"\n\n[dependencies]\nreqwest = \"0.11\"\n";
        let violations = scan_cargo_toml(Path::new("Cargo.toml"), src);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("banned crate 'reqwest'")));
    }

    #[test]
    fn cargo_toml_dotted_table_dependency_is_flagged() {
        let src = "[package]\nname = \"x\"\n\n[dependencies.hyper]\nversion = \"1\"\n";
        let violations = scan_cargo_toml(Path::new("Cargo.toml"), src);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("banned crate 'hyper'")));
    }

    #[test]
    fn cargo_toml_unrelated_dependency_is_not_flagged() {
        let src = "[package]\nname = \"x\"\n\n[dependencies]\nserde = \"1\"\n";
        assert!(scan_cargo_toml(Path::new("Cargo.toml"), src).is_empty());
    }

    #[test]
    fn cargo_toml_comment_mentioning_a_banned_crate_is_not_flagged() {
        let src = "[dependencies]\n# reqwest was considered and rejected\nserde = \"1\"\n";
        assert!(scan_cargo_toml(Path::new("Cargo.toml"), src).is_empty());
    }
}
