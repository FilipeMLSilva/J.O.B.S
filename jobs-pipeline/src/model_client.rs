//! Shared model-call seam. `dev::refine` (Stage A, milestone A6) and
//! `po::propose` (Stage P) both depend on this one trait — `po::model_client`
//! is a re-export of it, not a second definition (collapsed as part of
//! J.O.B.S milestone A7's cleanup pass; A6's own doc comment used to record
//! the duplication and ask for exactly this collapse once `po/` was back in
//! someone's file territory).
//!
//! Same no-network discipline as `po::model_client`: this crate never
//! depends on `jobs-bridge`, so a `ModelClient` implementation is free to
//! reach `vscode.lm` through the bridge (production, wired in `jobs-core`),
//! never a raw HTTP client — and this crate has no HTTP dependency to
//! misuse in the first place.

use std::fmt;

/// Something went wrong asking the model, distinct from the model answering
/// with content a caller's own validation then rejects. A `ModelClient`
/// error means no usable text came back at all (sidecar down, request timed
/// out, `vscode.lm` declined). Callers are expected to degrade rather than
/// fail outright on this — `dev::refine` falls back to the ticket's own
/// description, the same "it degrades, it doesn't fail" rule B2's kill
/// switch and `po::propose` both follow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelClientError(pub String);

impl fmt::Display for ModelClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "model client error: {}", self.0)
    }
}

impl std::error::Error for ModelClientError {}

/// A single request/response round trip with a model. `complete` takes a
/// fully-built prompt and returns the model's raw text response; the caller
/// parses and validates it, never this trait.
pub trait ModelClient {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Echo;
    impl ModelClient for Echo {
        fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
            Ok(prompt.to_string())
        }
    }

    struct AlwaysFails;
    impl ModelClient for AlwaysFails {
        fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
            Err(ModelClientError("sidecar down".to_string()))
        }
    }

    #[test]
    fn complete_round_trips() {
        assert_eq!(Echo.complete("hi").unwrap(), "hi");
    }

    #[test]
    fn complete_can_error() {
        assert!(AlwaysFails.complete("hi").is_err());
    }

    #[test]
    fn error_displays_the_message() {
        let err = ModelClientError("boom".to_string());
        assert_eq!(err.to_string(), "model client error: boom");
    }
}
