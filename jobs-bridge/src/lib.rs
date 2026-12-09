//! jobs-bridge: the JSON-RPC 2.0 transport between the TS extension (the
//! shell, which spawns the sidecar and holds network access) and jobs-core
//! (the sidecar, run as `jobs-core serve`). Framing is `Content-Length`
//! prefixed, LSP-style, over stdio.
//!
//! This crate has no network dependency and must never grow one — the
//! `model/request` outbound call in [`Bridge::call_model`] is how the
//! sidecar asks the shell to run a Copilot call instead of reaching out
//! itself (the design notes, milestone A2).

mod bridge;
mod frame;
mod message;

pub use bridge::{Bridge, BridgeError, Outbound, PROTOCOL_VERSION};
pub use frame::{decode, encode, read_frame, write_frame};
pub use message::{
    error_codes, error_response, notification, request, success_response, DecodeError, Message,
    RpcErrorObject,
};
