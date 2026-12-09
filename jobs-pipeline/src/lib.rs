//!
//! The real fetch/refine/assign/poll/verify wiring for Dev mode lands at
//! A6, in `dev` — its own stage machine (`dev::DevStage`), not this file's
//! `Stage`. `model_client` is the model-call trait Dev mode's `dev::refine`
//! uses; see its doc comment for why it duplicates rather than reuses
//! `po::model_client`'s copy of the same trait.
//!
//! `po` is Dev mode's sibling pipeline (Stage P, the design notes): user
//! story refinement and creation, deterministic and model-free at P1.

pub mod cancel;
pub mod dev;
pub mod model_client;
pub mod po;
pub mod review;

pub use cancel::CancelToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Context,
    Setup,
    Build,
    Validate,
    Docs,
    HowToTest,
    RunTests,
    Delivered,
}

impl Stage {
    /// The stage that follows this one, or `None` once delivered.
    pub fn next(self) -> Option<Stage> {
        match self {
            Stage::Context => Some(Stage::Setup),
            Stage::Setup => Some(Stage::Build),
            Stage::Build => Some(Stage::Validate),
            Stage::Validate => Some(Stage::Docs),
            Stage::Docs => Some(Stage::HowToTest),
            Stage::HowToTest => Some(Stage::RunTests),
            Stage::RunTests => Some(Stage::Delivered),
            Stage::Delivered => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Stage::Delivered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn walks_every_stage_in_order_to_delivered() {
        let mut stage = Stage::Context;
        let mut seen = vec![stage];
        while let Some(next) = stage.next() {
            seen.push(next);
            stage = next;
        }

        assert_eq!(
            seen,
            vec![
                Stage::Context,
                Stage::Setup,
                Stage::Build,
                Stage::Validate,
                Stage::Docs,
                Stage::HowToTest,
                Stage::RunTests,
                Stage::Delivered,
            ]
        );
        assert!(stage.is_terminal());
    }

    #[test]
    fn delivered_has_no_next_stage() {
        assert_eq!(Stage::Delivered.next(), None);
    }
}
