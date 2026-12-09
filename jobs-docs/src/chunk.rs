//! Splits a markdown document into chunks at heading boundaries
//! (the design notes C10: "Chunking by heading"). Each chunk carries the
//! file it came from, its heading and the anchor a citation can link to,
//! and the chain of ancestor headings above it — the pieces P4's cited
//! gap-filling needs to point at a specific place in a doc rather than
//! "somewhere in this file".

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chunk {
    pub file: String,
    /// Empty for the preamble before the first heading.
    pub heading: String,
    /// GitHub-style slug of `heading`, empty for the preamble. Unique
    /// within a file — a repeated heading gets `-1`, `-2`, … appended, the
    /// same way GitHub's own renderer disambiguates duplicate anchors.
    pub anchor: String,
    /// `heading`'s ancestors, outermost first, `heading` itself last.
    /// Empty for the preamble.
    pub heading_path: Vec<String>,
    pub text: String,
    /// This chunk's position within its file — a stable id even for the
    /// anchor-less preamble, and what `index.rs` sorts chunks by so
    /// persisted order never depends on a `BTreeMap`'s incidental
    /// iteration order.
    pub chunk_index: usize,
}

impl Chunk {
    /// The id a citation can quote and `index.rs` tracks this chunk under:
    /// `{file}#{anchor}` when there is one, `{file}#L{chunk_index}` for the
    /// anchor-less preamble.
    pub fn id(&self) -> String {
        if self.anchor.is_empty() {
            format!("{}#L{}", self.file, self.chunk_index)
        } else {
            format!("{}#{}", self.file, self.anchor)
        }
    }
}

struct HeadingFrame {
    level: u8,
    text: String,
}

/// Chunks `text` (the content of `file`) at every ATX heading (`#` … `######`),
/// tracking the ancestor chain so a citation can say "Configuration > Advanced
/// options" rather than just "Advanced options". A heading inside a fenced
/// code block (```` ``` ```` or `~~~`) is text, never a chunk boundary — a
/// shell comment (`# like this`) inside a fenced example must not fracture
/// the chunk it lives in.
pub fn chunk_markdown(file: &str, text: &str) -> Vec<Chunk> {
    let mut chunks: Vec<Chunk> = Vec::new();
    let mut stack: Vec<HeadingFrame> = Vec::new();
    let mut anchor_counts: BTreeMap<String, usize> = BTreeMap::new();

    let mut heading = String::new();
    let mut anchor = String::new();
    let mut path: Vec<String> = Vec::new();
    let mut body: Vec<&str> = Vec::new();
    let mut in_fence = false;
    let mut fence_marker: &str = "";

    for line in text.lines() {
        let trimmed = line.trim_start();

        if in_fence {
            body.push(line);
            if trimmed.starts_with(fence_marker) {
                in_fence = false;
            }
            continue;
        }

        if let Some(marker) = fence_open(trimmed) {
            in_fence = true;
            fence_marker = marker;
            body.push(line);
            continue;
        }

        if let Some((level, heading_text)) = parse_heading(line) {
            flush(&mut chunks, file, &heading, &anchor, &path, &body);
            body.clear();

            while stack.last().is_some_and(|frame| frame.level >= level) {
                stack.pop();
            }
            stack.push(HeadingFrame {
                level,
                text: heading_text.clone(),
            });

            path = stack.iter().map(|frame| frame.text.clone()).collect();
            heading = heading_text;
            anchor = unique_anchor(&mut anchor_counts, &slugify(&heading));
            continue;
        }

        body.push(line);
    }
    flush(&mut chunks, file, &heading, &anchor, &path, &body);

    chunks
}

fn flush(
    chunks: &mut Vec<Chunk>,
    file: &str,
    heading: &str,
    anchor: &str,
    path: &[String],
    body: &[&str],
) {
    let text = body.join("\n").trim().to_string();
    if heading.is_empty() && text.is_empty() {
        // Nothing precedes the first heading — not a real chunk.
        return;
    }
    let chunk_index = chunks.len();
    chunks.push(Chunk {
        file: file.to_string(),
        heading: heading.to_string(),
        anchor: anchor.to_string(),
        heading_path: path.to_vec(),
        text,
        chunk_index,
    });
}

fn fence_open(trimmed: &str) -> Option<&'static str> {
    if trimmed.starts_with("```") {
        Some("```")
    } else if trimmed.starts_with("~~~") {
        Some("~~~")
    } else {
        None
    }
}

/// An ATX heading line as `(level, text)`, or `None`. Requires the
/// mandatory space (or end of line) after the `#` run, and strips an
/// optional trailing closing sequence (`## Title ##`).
fn parse_heading(line: &str) -> Option<(u8, String)> {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('#') {
        return None;
    }
    let hashes = trimmed.chars().take_while(|&c| c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None; // "#5 not a heading" style false positive
    }

    let mut heading_text = rest.trim().to_string();
    while heading_text.ends_with('#') {
        heading_text.pop();
    }
    Some((hashes as u8, heading_text.trim().to_string()))
}

/// A GitHub-style anchor slug: lowercase, spaces/hyphens/underscores fold
/// to `-`, everything else (punctuation) is dropped, runs of `-` collapse.
fn slugify(heading: &str) -> String {
    let mut out = String::new();
    for ch in heading.chars() {
        if ch.is_alphanumeric() {
            out.extend(ch.to_lowercase());
        } else if ch == ' ' || ch == '-' || ch == '_' {
            out.push('-');
        }
    }
    out.split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

fn unique_anchor(counts: &mut BTreeMap<String, usize>, base: &str) -> String {
    let base = if base.is_empty() {
        "section".to_string()
    } else {
        base.to_string()
    };
    let count = counts.entry(base.clone()).or_insert(0);
    let anchor = if *count == 0 {
        base.clone()
    } else {
        format!("{base}-{count}")
    };
    *count += 1;
    anchor
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preamble_before_first_heading_is_its_own_chunk() {
        let chunks = chunk_markdown("doc.md", "Intro text.\n\n# Title\n\nBody.");
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].heading, "");
        assert_eq!(chunks[0].anchor, "");
        assert_eq!(chunks[0].text, "Intro text.");
        assert_eq!(chunks[1].heading, "Title");
        assert_eq!(chunks[1].anchor, "title");
        assert_eq!(chunks[1].text, "Body.");
    }

    #[test]
    fn empty_preamble_produces_no_chunk() {
        let chunks = chunk_markdown("doc.md", "# Title\n\nBody.");
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].heading, "Title");
    }

    #[test]
    fn heading_path_tracks_ancestors() {
        let text = "# A\n\nintro\n\n## B\n\nb text\n\n### C\n\nc text";
        let chunks = chunk_markdown("doc.md", text);
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].heading_path, vec!["A".to_string()]);
        assert_eq!(
            chunks[1].heading_path,
            vec!["A".to_string(), "B".to_string()]
        );
        assert_eq!(
            chunks[2].heading_path,
            vec!["A".to_string(), "B".to_string(), "C".to_string()]
        );
    }

    #[test]
    fn sibling_heading_pops_the_previous_subsection_off_the_path() {
        let text = "# A\n\n## B\n\nb text\n\n## C\n\nc text";
        let chunks = chunk_markdown("doc.md", text);
        // "A" itself becomes a chunk (heading present, even with no body of
        // its own), then "B" and "C" as siblings under it.
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].heading_path, vec!["A".to_string()]);
        assert_eq!(
            chunks[1].heading_path,
            vec!["A".to_string(), "B".to_string()]
        );
        assert_eq!(
            chunks[2].heading_path,
            vec!["A".to_string(), "C".to_string()]
        );
    }

    #[test]
    fn duplicate_headings_get_unique_anchors() {
        let text = "# Intro\n\nfirst\n\n# Intro\n\nsecond";
        let chunks = chunk_markdown("doc.md", text);
        assert_eq!(chunks[0].anchor, "intro");
        assert_eq!(chunks[1].anchor, "intro-1");
    }

    #[test]
    fn hash_inside_a_fenced_code_block_is_not_a_heading() {
        let text = "# Real heading\n\n```bash\n# not a heading, a shell comment\necho hi\n```\n\nafter fence";
        let chunks = chunk_markdown("doc.md", text);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].heading, "Real heading");
        assert!(chunks[0].text.contains("# not a heading, a shell comment"));
        assert!(chunks[0].text.contains("after fence"));
    }

    #[test]
    fn closing_atx_hashes_are_stripped() {
        let chunks = chunk_markdown("doc.md", "## Title ##\n\nbody");
        assert_eq!(chunks[0].heading, "Title");
    }

    #[test]
    fn a_hash_with_no_following_space_is_not_a_heading() {
        let chunks = chunk_markdown("doc.md", "#5 is not a heading\n\nmore text");
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].heading, "");
        assert!(chunks[0].text.contains("#5 is not a heading"));
    }

    #[test]
    fn chunk_id_uses_anchor_or_falls_back_to_line_position() {
        let chunks = chunk_markdown("guide.md", "preamble\n\n# Title\n\nbody");
        assert_eq!(chunks[0].id(), "guide.md#L0");
        assert_eq!(chunks[1].id(), "guide.md#title");
    }
}
