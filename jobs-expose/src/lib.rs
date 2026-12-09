//! jobs-expose: "Expose Mechanism".
//!
//! - [`prompts`]: one definition per model prompt (templates under `prompts/`),
//!   rendered by the pipelines and exported verbatim to the exposed folder.
//! - [`registry`]: the validated overrides loaded from that folder, plus the
//!   role/repo -> model hint.
//! - [`folder`]: writing, loading, backing up and upgrading `~/.copilot/jobs`.
//! - [`source`]: the J.O.B.S source in the exposed folder, its edits as a patch.
//! - [`patch`]: the improvement patch package (diff, base, note, results, sanitisation) for the maintainers and the lab.
//! - [`hardline`]: Stage K, what Expose does to the user's `~/.copilot` mechanism (classify, move with a manifest, restore).
//! - [`config`]: `models.json`, `repos.json` and the per-repo profile files.
//!
//! Only content can be overridden here: prompt text, role definitions, the repo
//! mapping and model names. The safety rules (mode lock, allow-list, never merge,
//! secret scan, sensitive-ticket stop, approval before writes, kill switch,
//! budget) are compiled elsewhere and never read from this crate.

pub mod config;
pub mod diff;
pub mod folder;
pub mod hardline;
pub mod mechanism;
pub mod patch;
pub mod prompts;
pub mod registry;
mod sha;
pub mod source;

pub use config::{ModelsConfig, RepoEntry, RepoProfile, ReposConfig};
pub use prompts::{render, render_template, PromptDef, PROMPTS};
pub use registry::{
    active_overrides, clear_role, model_hint, set_repo, set_role, ModelHint, OverrideRef, Warning,
};
pub use sha::sha256_hex;
