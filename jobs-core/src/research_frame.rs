//! Stage R (M5): research text in front of a model prompt. The extension gathers it (comments, links, sub-tasks, archive, docs, the ticket's
//! criteria), already safety-passed, capped and fenced as untrusted data; this puts it in FRONT of every model prompt of one request (data
//! first, the instructions after it). It is never part of the text the deterministic checks read. Used innermost in the model chain, so the
//! trace recorder and the answer log never hold it.

use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use serde_json::Value;

/// The most research text a request accepts, in characters (the extension caps it lower; this is the sidecar's own bound).
pub const MAX_RESEARCH_CHARS: usize = 40_000;

pub struct WithResearch<M> {
    pub inner: M,
    pub research: String,
}

impl<M: ModelClient> ModelClient for WithResearch<M> {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        if self.research.is_empty() {
            return self.inner.complete(prompt);
        }
        self.inner.complete(&format!(
            "{}

{}",
            self.research, prompt
        ))
    }
}

/// The `research` string of a request, bounded; empty when absent.
pub fn research_param(params: &Value) -> String {
    params
        .get("research")
        .and_then(Value::as_str)
        .map(|t| t.chars().take(MAX_RESEARCH_CHARS).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    struct Echo(RefCell<Vec<String>>);
    impl ModelClient for Echo {
        fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
            self.0.borrow_mut().push(prompt.to_string());
            Ok("ok".to_string())
        }
    }

    #[test]
    fn research_goes_first_and_an_empty_one_changes_nothing() {
        let with = WithResearch {
            inner: Echo(Default::default()),
            research: "DATA".to_string(),
        };
        with.complete("INSTRUCTIONS").unwrap();
        assert_eq!(
            with.inner.0.borrow()[0],
            "DATA

INSTRUCTIONS"
        );
        let none = WithResearch {
            inner: Echo(Default::default()),
            research: String::new(),
        };
        none.complete("INSTRUCTIONS").unwrap();
        assert_eq!(none.inner.0.borrow()[0], "INSTRUCTIONS");
    }

    #[test]
    fn the_param_is_bounded_and_absent_is_empty() {
        assert_eq!(research_param(&json!({})), "");
        assert_eq!(research_param(&json!({ "research": 5 })), "");
        let long = "x".repeat(MAX_RESEARCH_CHARS + 10);
        assert_eq!(
            research_param(&json!({ "research": long })).chars().count(),
            MAX_RESEARCH_CHARS
        );
    }
}
