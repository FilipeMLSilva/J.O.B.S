//! PO mode's pipeline stages (the design notes Stage P).
//!
//! P1: schema, parser and ambiguity detector. No model calls, no network —
//! everything in `detector`/`parser`/`schema` is regex and keyword matching
//! over text already in hand.
//!
//! P3: `propose` asks a model (through the injected [`ModelClient`] trait —
//! `jobs-pipeline` never depends on `jobs-bridge` directly) for findings P1's
//! regex-based matching missed, plus proposed edge cases, and runs every
//! candidate through a deterministic VERIFY gate before trusting it. See
//! `propose`'s module doc for the gate's rules.
//!
//! P4: `fill` proposes cited gap-fills from the C10 doc index (no citation,
//! no doc-fill). P5: `refine` turns the gaps into A7-shaped questions and a
//! resolvable session that yields the formatted story plus a resolution log.
//!
//! P6: `create` drafts a raw idea into a story through the same model seam and
//! feeds it through the detect, propose, fill and resolve stages above.

pub mod create;
pub mod detector;
pub mod fill;
pub mod gate;
pub mod model_client;
pub mod parser;
pub mod propose;
pub mod refine;
pub mod schema;

pub use create::{
    build_draft_prompt, draft_from_idea, render_story, start_creation, validate_story_text, Draft,
    DraftSource,
};
pub use detector::{detect, Finding, FindingKind, Glossary, TechnicalCategory};
pub use fill::{
    citation_resolves, fill_gaps, Citation, DocIndexPort, DocPassage, FillResult, GapFill,
};
pub use gate::{ensure_can_create_story, ensure_can_refine_story};
pub use model_client::{ModelClient, ModelClientError};
pub use parser::parse;
pub use propose::{build_prompt, propose_edge_cases, EdgeCase, ProposeResult};
pub use refine::{start_refinement, Answer, LogEntry, Question, RefineOutput, RefineSession};
pub use schema::{MissingPart, ParseResult, Scenario, Span, Story};
