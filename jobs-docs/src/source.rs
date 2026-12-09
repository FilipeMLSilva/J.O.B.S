//! Where documents come from. `DocSource` is the one seam that lets the
//! index stay ignorant of where a document lives — a repo's local markdown
//! folder today, Confluence over MCP once that lands (the design notes
//! C10's own note: "repo docs folder + Confluence via MCP"). `index.rs`,
//! `chunk.rs` and `bm25.rs` only ever talk to this trait; adding Confluence
//! later is a new implementation of it, not a change to any of those.

use std::fs;
use std::path::{Path, PathBuf};

use crate::error::DocsError;

/// A stable key for one document, before its content is read. `path` is
/// what `DocIndex` tracks across reindexes — a repo-relative path for local
/// markdown, a page id for a future Confluence source — and is always
/// forward-slash-separated so the same repo produces the same keys on
/// Windows and macOS (J.O.B.S targets both — README.md).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct DocRef {
    pub path: String,
}

/// A document's content, fetched on demand. Kept separate from `DocRef` so
/// a source with a cheaper freshness signal than "read the whole document"
/// (a Confluence page's own version number, for instance) can eventually
/// answer `list()` without paying for every page's body up front — local
/// markdown has no such shortcut, so `LocalMarkdownSource` below always
/// reads the file, and the index hashes whatever `read()` returns.
pub struct DocContent {
    pub text: String,
}

/// One place documents come from. `list()` runs on every status check and
/// reindex, so it must be cheap; `read()` is only called for documents
/// `DocIndex` has decided are new or possibly changed.
pub trait DocSource {
    /// A short label for this source, persisted alongside the index so a
    /// stored index from a different source is never silently mixed with
    /// this one's chunks (see `DocIndex::open`).
    fn source_id(&self) -> &str;
    /// Every document currently available, without necessarily reading it.
    fn list(&self) -> Result<Vec<DocRef>, DocsError>;
    /// The full content of one document `list()` returned.
    fn read(&self, doc_ref: &DocRef) -> Result<DocContent, DocsError>;
}

/// Directories never worth walking into: version control internals and
/// dependency/build output that can legitimately contain a `.md` file (a
/// vendored package's own README) which is not this repo's own
/// documentation. Kept separate from `jobs-lint`'s own `SKIP_DIRS` — that
/// one exists to keep this lab's identifying paths out of a packaged
/// binary and has a different job than "don't index a dependency's docs".
const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist", "vendor"];

/// The repo's own docs folder on local disk: every `.md`/`.markdown` file
/// under `root`, walked recursively.
pub struct LocalMarkdownSource {
    root: PathBuf,
}

impl LocalMarkdownSource {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

impl DocSource for LocalMarkdownSource {
    fn source_id(&self) -> &str {
        "local-markdown"
    }

    fn list(&self) -> Result<Vec<DocRef>, DocsError> {
        let mut out = Vec::new();
        if self.root.is_dir() {
            walk(&self.root, &self.root, &mut out)?;
        }
        out.sort();
        Ok(out)
    }

    fn read(&self, doc_ref: &DocRef) -> Result<DocContent, DocsError> {
        let full = self.root.join(&doc_ref.path);
        let text = fs::read_to_string(&full)?;
        Ok(DocContent { text })
    }
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<DocRef>) -> Result<(), DocsError> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();

        if path.is_dir() {
            if name.starts_with('.') || SKIP_DIRS.contains(&name.as_ref()) {
                continue;
            }
            walk(root, &path, out)?;
            continue;
        }

        let is_markdown = path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| {
                // MDX (Docusaurus, Nextra, Storybook docs) is Markdown with components: its headings chunk the same way.
                ext.eq_ignore_ascii_case("md")
                    || ext.eq_ignore_ascii_case("markdown")
                    || ext.eq_ignore_ascii_case("mdx")
            })
            .unwrap_or(false);
        if !is_markdown {
            continue;
        }

        let relative = path.strip_prefix(root).unwrap_or(&path);
        let relative = relative.to_string_lossy().replace('\\', "/");
        out.push(DocRef { path: relative });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-docs-source-test-{}-{name}",
            std::process::id()
        )))
    }

    #[test]
    fn lists_markdown_files_recursively_with_forward_slash_paths() {
        let root = temp_dir("recursive");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::write(root.join("top.md"), "# Top").unwrap();
        fs::write(root.join("nested/child.md"), "# Child").unwrap();
        fs::write(root.join("ignored.txt"), "not markdown").unwrap();

        let source = LocalMarkdownSource::new(&root);
        let mut paths: Vec<String> = source.list().unwrap().into_iter().map(|r| r.path).collect();
        paths.sort();
        assert_eq!(
            paths,
            vec!["nested/child.md".to_string(), "top.md".to_string()]
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn skips_dependency_and_vcs_directories() {
        let root = temp_dir("skip-dirs");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("node_modules/pkg/readme.md"), "# skip me").unwrap();
        fs::write(root.join(".git/COMMIT_EDITMSG.md"), "# skip me too").unwrap();
        fs::write(root.join("real.md"), "# keep me").unwrap();

        let source = LocalMarkdownSource::new(&root);
        let paths: Vec<String> = source.list().unwrap().into_iter().map(|r| r.path).collect();
        assert_eq!(paths, vec!["real.md".to_string()]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_returns_file_content() {
        let root = temp_dir("read");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("doc.md"), "# Hello\n\nBody text.").unwrap();

        let source = LocalMarkdownSource::new(&root);
        let doc_ref = DocRef {
            path: "doc.md".to_string(),
        };
        let content = source.read(&doc_ref).unwrap();
        assert_eq!(content.text, "# Hello\n\nBody text.");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_root_lists_empty_rather_than_erroring() {
        let root = temp_dir("missing");
        let _ = fs::remove_dir_all(&root);
        let source = LocalMarkdownSource::new(&root);
        assert_eq!(source.list().unwrap(), Vec::new());
    }
}
