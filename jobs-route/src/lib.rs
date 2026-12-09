//! C4 (the design notes Stage C): multi-repo.
//!
//! - [`route`]: deterministic ticket -> repos routing from config + ticket
//!   fields. No model: the same config and ticket always give the same
//!   routes, each with the reasons that produced it.
//! - [`build_plan`]: per-repo milestones on a `jobs_plan::Plan`, with a
//!   cross-repo dependency order from the config's `dependsOn`.
//! - [`fleet_view`]: one status row per repo, from that plan.
//! - [`drift`]: dependency drift across repos (same package, different
//!   versions), from manifests read off disk.
//! - [`probe`]: an unrouted repo is probed (manifests, lockfiles, CI) and an
//!   agent/skill is *proposed* from what was found. Nothing is written here;
//!   the caller shows the proposal and asks.
//!
//! Local files only; no network and no model.

pub mod drift;
pub mod fleet;
pub mod manifests;
pub mod milestones;
pub mod probe;
pub mod routing;
pub mod scaffold;
pub mod stack;

pub use drift::{drift, read_manifest, Drift, DriftKind, Manifest, VersionAt};
pub use fleet::{fleet_view, RepoState, RepoStatus};
pub use milestones::{build_plan, PlanBuildError};
pub use probe::{probe, propose, AgentProposal, RepoProbe};
pub use routing::{route, tied_top, RepoConfig, RepoRoute, RouteConfig, RouteTicket, Routing};
pub use scaffold::{scaffold, suggest_name, Commands, Scaffold, ScaffoldInput};
pub use stack::{classify, scan, Scan, Stack, StackGroup, StackId};

/// The part of `owner/name` after the last `/`.
pub fn short_name(repo: &str) -> &str {
    repo.rsplit('/').next().unwrap_or(repo)
}
