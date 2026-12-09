//! P3's model seam. This used to be a second, byte-for-byte copy of
//! `crate::model_client`'s `ModelClient`/`ModelClientError` — A6's own doc
//! comment on the root module flagged the duplication and asked whoever
//! next had `po/` in their file territory to collapse it into a re-export.
//! That's this file now: one trait definition lives in
//! `jobs-pipeline/src/model_client.rs`, and both `dev::refine` and
//! `po::propose` depend on that single copy. Nothing outside this crate
//! needs to change — `po::model_client::ModelClient` and
//! `po::ModelClient` (re-exported from `po::mod`) still resolve, just to
//! the shared type now instead of a duplicate.
//!
//! Same no-network discipline as everywhere else in J.O.B.S (see
//! `jobs-guard`'s no-network lint): a `ModelClient` implementation is free to
//! reach `vscode.lm` through the bridge, never a raw HTTP client, and this
//! crate has no HTTP dependency to misuse in the first place.

pub use crate::model_client::{ModelClient, ModelClientError};
