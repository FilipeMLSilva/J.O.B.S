//! JSON-RPC 2.0 message shapes. A request, a notification and a response are
//! told apart by which fields are present on the wire — JSON-RPC has no
//! separate envelope tag — so `RawEnvelope` is the permissive on-the-wire
//! shape, and `Message` is the classified, ergonomic form the rest of this
//! crate works with.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const JSONRPC_VERSION: &str = "2.0";

/// Standard and JOBS-specific JSON-RPC error codes.
pub mod error_codes {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    /// The `initialize` handshake's protocol version did not match. Not part
    /// of the JSON-RPC base spec; chosen from the reserved server-error range.
    pub const VERSION_MISMATCH: i64 = -32000;
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcErrorObject {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcErrorObject {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }
}

impl std::fmt::Display for RpcErrorObject {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

/// The permissive on-the-wire shape. Every field but `jsonrpc` is optional
/// because which ones are set is exactly what tells a request from a
/// notification from a response.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct RawEnvelope {
    jsonrpc: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcErrorObject>,
}

/// A classified JSON-RPC 2.0 message.
#[derive(Debug, Clone)]
pub enum Message {
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    Response {
        id: Value,
        outcome: Result<Value, RpcErrorObject>,
    },
}

#[derive(Debug)]
pub enum DecodeError {
    /// The body was not valid JSON, or not a JSON object at all.
    Json(serde_json::Error),
    /// It parsed as JSON but has neither `method` nor `id`, so it is none of
    /// the three JSON-RPC message shapes.
    Malformed(&'static str),
}

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DecodeError::Json(err) => write!(f, "invalid JSON: {err}"),
            DecodeError::Malformed(reason) => write!(f, "malformed JSON-RPC message: {reason}"),
        }
    }
}

impl std::error::Error for DecodeError {}

impl Message {
    pub fn parse(body: &str) -> Result<Message, DecodeError> {
        let raw: RawEnvelope = serde_json::from_str(body).map_err(DecodeError::Json)?;

        if let Some(method) = raw.method {
            let params = raw.params.unwrap_or(Value::Null);
            match raw.id {
                Some(id) => Ok(Message::Request { id, method, params }),
                None => Ok(Message::Notification { method, params }),
            }
        } else if let Some(id) = raw.id {
            let outcome = match raw.error {
                Some(err) => Err(err),
                None => Ok(raw.result.unwrap_or(Value::Null)),
            };
            Ok(Message::Response { id, outcome })
        } else {
            Err(DecodeError::Malformed(
                "message has neither a 'method' nor an 'id'",
            ))
        }
    }

    fn to_wire(&self) -> RawEnvelope {
        match self {
            Message::Request { id, method, params } => RawEnvelope {
                jsonrpc: JSONRPC_VERSION.to_string(),
                id: Some(id.clone()),
                method: Some(method.clone()),
                params: Some(params.clone()),
                result: None,
                error: None,
            },
            Message::Notification { method, params } => RawEnvelope {
                jsonrpc: JSONRPC_VERSION.to_string(),
                id: None,
                method: Some(method.clone()),
                params: Some(params.clone()),
                result: None,
                error: None,
            },
            Message::Response { id, outcome } => {
                let (result, error) = match outcome {
                    Ok(value) => (Some(value.clone()), None),
                    Err(err) => (None, Some(err.clone())),
                };
                RawEnvelope {
                    jsonrpc: JSONRPC_VERSION.to_string(),
                    id: Some(id.clone()),
                    method: None,
                    params: None,
                    result,
                    error,
                }
            }
        }
    }

    /// Serialize to a JSON string ready to be framed with `frame::write_frame`.
    pub fn encode(&self) -> String {
        serde_json::to_string(&self.to_wire()).expect("Message always serializes to JSON")
    }
}

pub fn request(id: Value, method: impl Into<String>, params: Value) -> Message {
    Message::Request {
        id,
        method: method.into(),
        params,
    }
}

pub fn notification(method: impl Into<String>, params: Value) -> Message {
    Message::Notification {
        method: method.into(),
        params,
    }
}

pub fn success_response(id: Value, result: Value) -> Message {
    Message::Response {
        id,
        outcome: Ok(result),
    }
}

pub fn error_response(id: Value, error: RpcErrorObject) -> Message {
    Message::Response {
        id,
        outcome: Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_a_request() {
        let msg = Message::parse(r#"{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}"#)
            .expect("parses");
        match msg {
            Message::Request { id, method, params } => {
                assert_eq!(id, json!(1));
                assert_eq!(method, "ping");
                assert_eq!(params, json!({}));
            }
            other => panic!("expected Request, got {other:?}"),
        }
    }

    #[test]
    fn parses_a_notification_missing_id() {
        let msg =
            Message::parse(r#"{"jsonrpc":"2.0","method":"log","params":{"x":1}}"#).expect("parses");
        assert!(matches!(msg, Message::Notification { method, .. } if method == "log"));
    }

    #[test]
    fn parses_a_success_response() {
        let msg =
            Message::parse(r#"{"jsonrpc":"2.0","id":2,"result":{"ok":true}}"#).expect("parses");
        match msg {
            Message::Response { id, outcome } => {
                assert_eq!(id, json!(2));
                assert_eq!(outcome.unwrap(), json!({"ok": true}));
            }
            other => panic!("expected Response, got {other:?}"),
        }
    }

    #[test]
    fn parses_an_error_response() {
        let msg =
            Message::parse(r#"{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"nope"}}"#)
                .expect("parses");
        match msg {
            Message::Response { outcome, .. } => {
                let err = outcome.unwrap_err();
                assert_eq!(err.code, -32601);
                assert_eq!(err.message, "nope");
            }
            other => panic!("expected Response, got {other:?}"),
        }
    }

    #[test]
    fn rejects_a_message_with_neither_method_nor_id() {
        let err = Message::parse(r#"{"jsonrpc":"2.0"}"#).unwrap_err();
        assert!(matches!(err, DecodeError::Malformed(_)));
    }

    #[test]
    fn rejects_invalid_json() {
        let err = Message::parse("not json").unwrap_err();
        assert!(matches!(err, DecodeError::Json(_)));
    }

    #[test]
    fn request_round_trips_through_encode_and_parse() {
        let original = request(json!(7), "initialize", json!({"protocolVersion": "1.0.0"}));
        let encoded = original.encode();
        let parsed = Message::parse(&encoded).unwrap();
        match parsed {
            Message::Request { id, method, params } => {
                assert_eq!(id, json!(7));
                assert_eq!(method, "initialize");
                assert_eq!(params, json!({"protocolVersion": "1.0.0"}));
            }
            other => panic!("expected Request, got {other:?}"),
        }
    }

    #[test]
    fn error_response_encodes_without_a_result_field() {
        let msg = error_response(
            json!(1),
            RpcErrorObject::new(error_codes::METHOD_NOT_FOUND, "no"),
        );
        let encoded = msg.encode();
        assert!(!encoded.contains("\"result\""));
        assert!(encoded.contains("\"error\""));
    }
}
