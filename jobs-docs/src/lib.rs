//!
//! `DocSource` (`source.rs`) is the one seam between the index and where
//! documents live — `LocalMarkdownSource` today, a Confluence source
//! reached over MCP later (C10's own row in the design notes: "repo docs
//! folder + Confluence via MCP"; P4 depends on "C10 (or its core)"), added
//! as a second implementation of the trait without changing `DocIndex`,
//! `chunk.rs` or `bm25.rs` at all.
//!
//! ```text
//! DocSource ──list/read──▶ chunk_markdown ──▶ Chunk (file, heading, anchor,
//!                                              heading_path, text)
//!                                                 │
//!                                        content_hash per file
//!                                                 │
//!                                     DocIndex (plan / apply / save)
//!                                                 │
//!                                    bm25::search ──▶ SearchHit (citation)
//! ```
//!

pub mod bm25;
pub mod chunk;
pub mod error;
pub mod excerpt;
pub mod generate;
pub mod hash;
pub mod index;
pub mod knowledge;
pub mod source;
pub mod structure;

pub use chunk::{chunk_markdown, Chunk};
pub use error::DocsError;
pub use hash::content_hash;
pub use index::{DocIndex, DocsStatus, ReindexPlan, ReindexReport, SearchHit, VerifyReport};
pub use source::{DocContent, DocRef, DocSource, LocalMarkdownSource};
