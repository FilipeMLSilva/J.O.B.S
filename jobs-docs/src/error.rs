//! `jobs-docs`'s one error type, same shape as `jobs-record`'s
//! `RecordStoreError` and `jobs-decision`'s `LedgerError`: a plain enum with
//! `From` conversions, no `anyhow`/`thiserror` dependency.

use std::fmt;

#[derive(Debug)]
pub enum DocsError {
    Io(std::io::Error),
    Json(serde_json::Error),
    /// A `DocSource` implementation's own failure — reading a file that
    /// vanished between `list()` and `read()`, a malformed page from a
    /// future Confluence source, and so on. Carries a message rather than
    /// wrapping an arbitrary source-specific error type, since `DocSource`
    /// itself is generic over what a source even is.
    Source(String),
}

impl fmt::Display for DocsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DocsError::Io(err) => write!(f, "jobs-docs io error: {err}"),
            DocsError::Json(err) => write!(f, "jobs-docs json error: {err}"),
            DocsError::Source(msg) => write!(f, "jobs-docs source error: {msg}"),
        }
    }
}

impl std::error::Error for DocsError {}

impl From<std::io::Error> for DocsError {
    fn from(err: std::io::Error) -> Self {
        DocsError::Io(err)
    }
}

impl From<serde_json::Error> for DocsError {
    fn from(err: serde_json::Error) -> Self {
        DocsError::Json(err)
    }
}
