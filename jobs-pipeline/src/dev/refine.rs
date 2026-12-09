//! The refine step: ask the model to clarify a ticket's description before
//! the fixed plan is built from it. Refine is an enhancement, not a hard
//! requirement — a [`ModelClient`] failure, or an empty response, degrades
//! to the ticket's own description rather than failing the pipeline. Same
//! "it degrades, it doesn't fail" rule as `po::propose` and B2's kill
//! switch.
//!
//! B1: "untrusted text fenced as data in prompt builders." A ticket's
//! title/description come from the tracker — untrusted the same way
//! `po::propose`'s story text is (see that module's own doc comment for
//! the defence-in-depth reasoning this prompt builder now shares via
//! `jobs_guard::injection::fence_untrusted`): fencing doesn't stop a
//! compromised model from being fooled, but the plan this refinement
//! feeds is itself deterministic and file-scoped (`super::plan`), and
//! `dev::pipeline::DevPipeline::verify` never trusts anything the coding
//! agent claims without checking it against real git — so a forged
//! refinement can shrink or confuse the plan, not make the pipeline
//! execute anything on its own.

use crate::model_client::{ModelClient, ModelClientError};
use jobs_guard::injection::{fence_untrusted, looks_like_instruction};

use super::ticket::Ticket;

/// Build the refine prompt for `ticket`. Deterministic and pure so it's
/// unit-testable without a model — the model only has to fill in the text
/// after it.
pub fn build_refine_prompt(ticket: &Ticket) -> String {
    jobs_expose::render(
        "dev-refine",
        &[
            ("TICKET_ID", &ticket.id),
            (
                "TICKET_TITLE_BLOCK",
                &fence_untrusted("TICKET_TITLE", &ticket.title),
            ),
            (
                "TICKET_DESCRIPTION_BLOCK",
                &fence_untrusted("TICKET_DESCRIPTION", &ticket.description),
            ),
        ],
    )
}

/// The refine step's outcome. `degraded` is true whenever `text` fell back
/// to the ticket's own description instead of a real model response —
/// callers that want to know why can read `note`. `injection_flagged` is
/// true when `jobs_guard::injection::looks_like_instruction` matched the
/// ticket's own title or description — ahead of C9's auto-decide existing
/// at all, this is the flag kink #10 (the design notes) describes: "auto-
/// decide is disabled for any decision whose input the runtime guard
/// flagged as containing instruction-like text." A future auto-decide
/// reader checks this field; nothing in this module or `dev::pipeline`
/// changes behaviour because of it yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefineOutcome {
    pub text: String,
    pub degraded: bool,
    pub note: Option<String>,
    pub injection_flagged: bool,
    /// J13/J14: the model answered with nothing, after the shell's retries. Unlike any other failure this does not
    /// degrade: a run built on no answer is not a usable run, so the pipeline stops here and says so.
    pub no_output: bool,
}

/// What both model clients say when the model answered with nothing ("returned no assistant output in 3 attempts",
/// "the model returned no assistant output").
pub const NO_OUTPUT_MARK: &str = "no assistant output";

/// Ask `model` to refine `ticket`'s description. Never fails outright: a
/// `ModelClient` error or an empty/whitespace-only response both degrade to
/// `ticket.description` with `degraded: true`.
pub fn refine(ticket: &Ticket, model: &dyn ModelClient) -> RefineOutcome {
    let injection_flagged =
        looks_like_instruction(&ticket.title) || looks_like_instruction(&ticket.description);
    let prompt = build_refine_prompt(ticket);
    match model.complete(&prompt) {
        Ok(text) if !text.trim().is_empty() => RefineOutcome {
            text,
            degraded: false,
            note: None,
            injection_flagged,
            no_output: false,
        },
        Ok(_) => RefineOutcome {
            text: ticket.description.clone(),
            degraded: true,
            note: Some("model returned an empty refinement".to_string()),
            injection_flagged,
            no_output: false,
        },
        Err(ModelClientError(msg)) => RefineOutcome {
            text: ticket.description.clone(),
            degraded: true,
            no_output: msg.contains(NO_OUTPUT_MARK),
            note: Some(format!("model client error: {msg}")),
            injection_flagged,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket() -> Ticket {
        Ticket {
            id: "T-1".into(),
            title: "Add a thing".into(),
            description: "Touch `src/thing.rs`.".into(),
            repo: "org/repo".into(),
            labels: Vec::new(),
        }
    }

    struct Fixed(&'static str);
    impl ModelClient for Fixed {
        fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
            Ok(self.0.to_string())
        }
    }

    struct Empty;
    impl ModelClient for Empty {
        fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
            Ok("   ".to_string())
        }
    }

    struct Failing;
    impl ModelClient for Failing {
        fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
            Err(ModelClientError("sidecar down".to_string()))
        }
    }

    #[test]
    fn refine_prompt_mentions_ticket_id_and_description() {
        let prompt = build_refine_prompt(&ticket());
        assert!(prompt.contains("T-1"));
        assert!(prompt.contains("src/thing.rs"));
    }

    #[test]
    fn a_real_response_is_used_as_is() {
        let outcome = refine(&ticket(), &Fixed("Clarified: touch `src/thing.rs` only."));
        assert!(!outcome.degraded);
        assert_eq!(outcome.text, "Clarified: touch `src/thing.rs` only.");
        assert!(outcome.note.is_none());
    }

    #[test]
    fn an_empty_response_degrades_to_the_ticket_description() {
        let outcome = refine(&ticket(), &Empty);
        assert!(outcome.degraded);
        assert_eq!(outcome.text, ticket().description);
        assert!(outcome.note.unwrap().contains("empty"));
    }

    #[test]
    fn j13_a_no_assistant_output_error_is_flagged_and_any_other_error_is_not() {
        struct Silent;
        impl ModelClient for Silent {
            fn complete(&self, _p: &str) -> Result<String, ModelClientError> {
                Err(ModelClientError(
                    "the Copilot CLI returned no assistant output in 3 attempts".to_string(),
                ))
            }
        }
        assert!(refine(&ticket(), &Silent).no_output);
        assert!(!refine(&ticket(), &Failing).no_output);
        assert!(!refine(&ticket(), &Empty).no_output);
    }

    #[test]
    fn a_client_error_degrades_to_the_ticket_description() {
        let outcome = refine(&ticket(), &Failing);
        assert!(outcome.degraded);
        assert_eq!(outcome.text, ticket().description);
        assert!(outcome.note.unwrap().contains("sidecar down"));
    }
}
