//! Stage C, Dev mode: the PR inbox (C1) and PR review (C2).
//!
//! Pure logic, free of the network, a subprocess and the filesystem like the
//! rest of this crate. `inbox` groups fetched pull requests by their
//! `[TICKET-XXXX]` title prefix; `draft` compares a diff with a ticket's
//! acceptance criteria and builds one batched draft review; `approval` is the
//! A7 popup a draft must pass before anything is posted.

pub mod approval;
pub mod draft;
pub mod inbox;
