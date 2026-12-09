//! The ticket a Dev-mode pipeline run works on, and the seam that fetches
//! one. Production reaches the tracker through MCP, relayed through the
//! shell (the TS extension holds the MCP connection; this crate never
//! touches the network) — `jobs-core` wires a real implementation over
//! `jobs-bridge` at composition time, once a `ticket/fetch` outbound method
//! exists there. Tests and the sandbox demo use fixture-backed
//! implementations instead (see `dev::sandbox` and `tests/dev_fixture.rs`).

use serde::{Deserialize, Serialize};
use std::fmt;

/// One ticket, already resolved to the fields the rest of the Dev-mode
/// pipeline needs. `description` is free text; the plan builder
/// (`dev::plan`) pulls any backtick-quoted file paths out of it
/// deterministically rather than this struct trying to model that
/// structure itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ticket {
    pub id: String,
    pub title: String,
    pub description: String,
    pub repo: String,
    /// Tracker labels, when the source has them. Feeds the sensitive-ticket
    /// scan (`jobs_guard::sensitive_ticket::scan_ticket`), where a curated
    /// label is the strongest signal. `#[serde(default)]` so a source that
    /// sends none is read as "no labels", never a parse error.
    #[serde(default)]
    pub labels: Vec<String>,
}

/// No usable ticket came back — not found, the tracker was unreachable, or
/// the shell declined the MCP call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TicketSourceError(pub String);

impl fmt::Display for TicketSourceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ticket source error: {}", self.0)
    }
}

impl std::error::Error for TicketSourceError {}

/// Fetch one ticket by id. Injected so the pipeline never depends on how
/// the fetch actually happens.
pub trait TicketSource {
    fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    struct OneTicket(Ticket);

    impl TicketSource for OneTicket {
        fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
            if ticket_id == self.0.id {
                Ok(self.0.clone())
            } else {
                Err(TicketSourceError(format!("no such ticket: {ticket_id}")))
            }
        }
    }

    fn sample() -> Ticket {
        Ticket {
            id: "T-1".into(),
            title: "Add a thing".into(),
            description: "Touch `src/thing.rs`.".into(),
            repo: "org/repo".into(),
            labels: Vec::new(),
        }
    }

    #[test]
    fn fetch_returns_the_matching_ticket() {
        let source = OneTicket(sample());
        assert_eq!(source.fetch("T-1").unwrap().title, "Add a thing");
    }

    #[test]
    fn fetch_errors_on_an_unknown_id() {
        let source = OneTicket(sample());
        assert!(source.fetch("T-2").is_err());
    }

    #[test]
    fn ticket_round_trips_through_json() {
        let ticket = sample();
        let json = serde_json::to_string(&ticket).expect("serialize");
        let back: Ticket = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(ticket, back);
    }

    #[test]
    fn error_displays_the_message() {
        let err = TicketSourceError("not found".to_string());
        assert_eq!(err.to_string(), "ticket source error: not found");
    }
}
