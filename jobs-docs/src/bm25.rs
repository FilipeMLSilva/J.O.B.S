//! BM25 lexical scoring over chunks (the design notes C10: "BM25 or
//! equivalent lexical scoring"). Deterministic and free of any model call —
//! the same "no model, no network" constraint `jobs-docs` is built under
//! end to end.

use std::collections::BTreeMap;

use crate::chunk::Chunk;

const K1: f64 = 1.5;
const B: f64 = 0.75;

/// Lowercased word tokens: runs of Unicode alphanumeric characters, split on
/// everything else. Kept deliberately small — no stemming, no stopword list
/// — because BM25's own IDF term already discounts a word that appears in
/// every chunk, and a citation index should match what is actually written
/// in the doc rather than a normalised guess at it.
pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            current.extend(ch.to_lowercase());
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

struct Document {
    term_freq: BTreeMap<String, usize>,
    length: usize,
}

/// The text BM25 actually scores for one chunk: its heading chain plus its
/// body. A query on a heading word — often the most specific word in a doc
/// — can then find the chunk even if that word is never repeated in the
/// body, the same reasoning `system/know/recall.py`'s title-prefixed
/// passages use for its semantic channel, applied here to BM25's one field
/// instead of a second embedding.
fn document_text(chunk: &Chunk) -> String {
    let mut text = chunk.heading_path.join(" ");
    if !text.is_empty() {
        text.push(' ');
    }
    text.push_str(&chunk.text);
    text
}

fn build_documents(chunks: &[Chunk]) -> Vec<Document> {
    chunks
        .iter()
        .map(|chunk| {
            let tokens = tokenize(&document_text(chunk));
            let mut term_freq: BTreeMap<String, usize> = BTreeMap::new();
            for token in &tokens {
                *term_freq.entry(token.clone()).or_insert(0) += 1;
            }
            let length = tokens.len();
            Document { term_freq, length }
        })
        .collect()
}

/// `(chunk_index, score)` for every chunk sharing at least one query term,
/// best first. Ties broken by `(file, chunk_index)` so results are stable
/// across runs — a search whose order can silently reshuffle between two
/// identical calls is not the deterministic surface C10 asks for.
pub fn search(chunks: &[Chunk], query: &str, limit: usize) -> Vec<(usize, f64)> {
    let query_terms = tokenize(query);
    if query_terms.is_empty() || chunks.is_empty() {
        return Vec::new();
    }

    let documents = build_documents(chunks);
    let n = documents.len() as f64;
    let avg_len = if documents.is_empty() {
        0.0
    } else {
        documents.iter().map(|d| d.length as f64).sum::<f64>() / n
    };

    let mut doc_freq: BTreeMap<&str, usize> = BTreeMap::new();
    for term in &query_terms {
        let df = documents
            .iter()
            .filter(|d| d.term_freq.contains_key(term))
            .count();
        doc_freq.insert(term.as_str(), df);
    }

    let mut scored: Vec<(usize, f64)> = Vec::new();
    for (index, doc) in documents.iter().enumerate() {
        let mut score = 0.0;
        for term in &query_terms {
            let freq = *doc.term_freq.get(term).unwrap_or(&0);
            if freq == 0 {
                continue;
            }
            let df = *doc_freq.get(term.as_str()).unwrap_or(&0) as f64;
            let idf = ((n - df + 0.5) / (df + 0.5) + 1.0).ln();
            let len_norm = if avg_len > 0.0 {
                doc.length as f64 / avg_len
            } else {
                1.0
            };
            let freq = freq as f64;
            score += idf * (freq * (K1 + 1.0)) / (freq + K1 * (1.0 - B + B * len_norm));
        }
        if score > 0.0 {
            scored.push((index, score));
        }
    }

    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| chunks[a.0].file.cmp(&chunks[b.0].file))
            .then_with(|| a.0.cmp(&b.0))
    });
    scored.truncate(limit);
    scored
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(file: &str, heading: &str, text: &str, index: usize) -> Chunk {
        Chunk {
            file: file.to_string(),
            heading: heading.to_string(),
            anchor: heading.to_lowercase().replace(' ', "-"),
            heading_path: if heading.is_empty() {
                vec![]
            } else {
                vec![heading.to_string()]
            },
            text: text.to_string(),
            chunk_index: index,
        }
    }

    #[test]
    fn tokenize_lowercases_and_splits_on_punctuation() {
        assert_eq!(
            tokenize("Hello, World!"),
            vec!["hello".to_string(), "world".to_string()]
        );
    }

    #[test]
    fn empty_query_returns_no_results() {
        let chunks = vec![chunk("a.md", "A", "quota and budget", 0)];
        assert!(search(&chunks, "", 5).is_empty());
        assert!(search(&chunks, "   ", 5).is_empty());
    }

    #[test]
    fn a_chunk_with_no_matching_term_is_excluded() {
        let chunks = vec![
            chunk("a.md", "Quota", "the daily quota resets at midnight", 0),
            chunk("b.md", "Unrelated", "nothing to do with the query here", 1),
        ];
        let hits = search(&chunks, "quota", 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, 0);
    }

    #[test]
    fn more_term_repetition_ranks_higher() {
        let chunks = vec![
            chunk("a.md", "Weak", "budget mentioned once here", 0),
            chunk(
                "b.md",
                "Strong",
                "budget budget budget budget everywhere about budget",
                1,
            ),
        ];
        let hits = search(&chunks, "budget", 5);
        assert_eq!(
            hits[0].0, 1,
            "the chunk repeating the term should rank first"
        );
    }

    #[test]
    fn results_are_limited_and_deterministically_ordered() {
        let chunks: Vec<Chunk> = (0..5)
            .map(|i| chunk("a.md", "H", "quota appears here", i))
            .collect();
        let hits = search(&chunks, "quota", 2);
        assert_eq!(hits.len(), 2);
        // Every chunk scores identically here, so the tie-break
        // (file, chunk_index) must decide the order deterministically.
        assert_eq!(hits[0].0, 0);
        assert_eq!(hits[1].0, 1);
    }

    #[test]
    fn heading_words_are_searchable_even_when_absent_from_the_body() {
        let chunks = vec![chunk("a.md", "Deployment", "shipped as a single binary", 0)];
        let hits = search(&chunks, "deployment", 5);
        assert_eq!(hits.len(), 1);
    }
}
