//! The sidecar's dispatcher: reads framed JSON-RPC messages from `R`, writes
//! framed JSON-RPC messages to `W`, answers the built-in methods
//! (`initialize`, `ping`, `shutdown`) and can itself place an outbound
//! `model/request` call and block for its correlated response — the
//! mechanism the sidecar uses to ask the shell (the TS extension) to run a
//! Copilot call, since this crate has no network access at all and must
//! never gain any.
//!
//! One `Bridge` owns one connection end-to-end. It is not thread-safe by
//! itself; a caller who needs to interleave "wait for the model" with
//! "answer other inbound requests" gets that for free because `call_model`
//! and `serve` share the same read/dispatch step.

use std::collections::VecDeque;
use std::io::{BufReader, Read, Write};

use serde_json::{json, Value};

use crate::frame::{read_frame, write_frame};
use crate::message::{
    error_codes, error_response, request, success_response, DecodeError, Message, RpcErrorObject,
};

/// The protocol version this build of jobs-bridge speaks. The TS side must
/// carry the same string (see `extension/src/protocol.ts`); there is no
/// shared build artifact yet to enforce that automatically, so a version
/// bump here needs a matching bump there.
pub const PROTOCOL_VERSION: &str = "1.0.0";

#[derive(Debug)]
pub enum BridgeError {
    Io(std::io::Error),
    /// The pipe closed while a call was still outstanding.
    Eof,
    /// The far end answered an outbound call with a JSON-RPC error.
    RemoteError(RpcErrorObject),
    /// Something arrived that made completing the current operation
    /// impossible (e.g. a shutdown while `call_model` was still waiting).
    UnexpectedMessage(&'static str),
}

impl std::fmt::Display for BridgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BridgeError::Io(err) => write!(f, "io error: {err}"),
            BridgeError::Eof => write!(f, "connection closed"),
            BridgeError::RemoteError(err) => write!(f, "remote error {err}"),
            BridgeError::UnexpectedMessage(reason) => write!(f, "unexpected message: {reason}"),
        }
    }
}

impl std::error::Error for BridgeError {}

impl From<std::io::Error> for BridgeError {
    fn from(err: std::io::Error) -> Self {
        BridgeError::Io(err)
    }
}

/// What one `recv` produced.
enum Recv {
    Eof,
    Message(Message),
    /// The frame did not parse as a JSON-RPC message; an error response was
    /// already sent (per spec, with `id: null`), and the caller should just
    /// keep reading.
    HandledInvalid,
}

/// Handler for inbound requests that arrive while an outbound call is
/// waiting for its response (see [`Bridge::set_interleaved_handler`]).
type InterleavedHandler = Box<dyn FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>>>;

/// The sidecar's way to ask the shell (the TS extension) to do something
/// on its behalf and block for the answer. [`Bridge`] implements it; code
/// that only needs to *place* calls (jobs-core's remote pipeline ports)
/// depends on this trait so tests can substitute a scripted fake.
pub trait Outbound {
    fn call(&mut self, method: &str, params: Value) -> Result<Value, BridgeError>;
}

pub struct Bridge<R, W> {
    reader: BufReader<R>,
    writer: W,
    next_outbound_id: u64,
    shutting_down: bool,
    interleaved: Option<InterleavedHandler>,
    /// Requests that arrived while an outbound call was waiting and that the interleaved handler does not answer. They are
    /// answered in arrival order once the request in progress is done (they used to be refused as an unknown method).
    deferred: VecDeque<Message>,
    /// What the shell said the request being served is for (its ticket and kind of work, under [`SCOPE_KEY`]). Opaque here: it goes back
    /// with every `model/request` the request leads to, so the shell counts, caps and stops that call as the ticket's.
    scope: Option<Value>,
}

/// The one key of `params` this transport keeps for itself; no handler sees it.
const SCOPE_KEY: &str = "_scope";

fn take_scope(params: &mut Value) -> Option<Value> {
    params.as_object_mut()?.remove(SCOPE_KEY)
}

impl<R: Read, W: Write> Bridge<R, W> {
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            next_outbound_id: 1,
            shutting_down: false,
            interleaved: None,
            deferred: VecDeque::new(),
            scope: None,
        }
    }

    /// Register the handler used for inbound requests that arrive while an
    /// outbound [`Outbound::call`] is waiting for its response. Without one
    /// only the built-in methods are answered then. A long-running handler
    /// (e.g. a live pipeline run that keeps calling out to the shell) needs
    /// this so `control/stopAll` can still reach it mid-run.
    pub fn set_interleaved_handler<F>(&mut self, handler: F)
    where
        F: FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> + 'static,
    {
        self.interleaved = Some(Box::new(handler));
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down
    }

    fn fresh_id(&mut self) -> Value {
        let id = self.next_outbound_id;
        self.next_outbound_id += 1;
        json!(id)
    }

    fn send(&mut self, message: &Message) -> Result<(), BridgeError> {
        write_frame(&mut self.writer, &message.encode())?;
        Ok(())
    }

    fn recv(&mut self) -> Result<Recv, BridgeError> {
        let body = read_frame(&mut self.reader)?;
        let Some(body) = body else {
            return Ok(Recv::Eof);
        };
        match Message::parse(&body) {
            Ok(message) => Ok(Recv::Message(message)),
            Err(err) => {
                let code = match &err {
                    DecodeError::Json(_) => error_codes::PARSE_ERROR,
                    DecodeError::Malformed(_) => error_codes::INVALID_REQUEST,
                };
                self.send(&error_response(
                    Value::Null,
                    RpcErrorObject::new(code, err.to_string()),
                ))?;
                Ok(Recv::HandledInvalid)
            }
        }
    }

    fn handle_initialize(&self, params: &Value) -> Result<Value, RpcErrorObject> {
        match params.get("protocolVersion").and_then(Value::as_str) {
            Some(version) if version == PROTOCOL_VERSION => {
                Ok(json!({ "protocolVersion": PROTOCOL_VERSION }))
            }
            Some(version) => Err(RpcErrorObject::new(
                error_codes::VERSION_MISMATCH,
                format!(
                    "protocol version mismatch: client sent '{version}', server speaks '{PROTOCOL_VERSION}'"
                ),
            )),
            None => Err(RpcErrorObject::new(
                error_codes::INVALID_PARAMS,
                "'initialize' requires a string 'protocolVersion' param",
            )),
        }
    }

    /// Answer one inbound request/notification, trying the built-in
    /// protocol methods (`initialize`/`ping`/`shutdown`) first and falling
    /// back to `extra` for anything else. `extra` only ever sees a method
    /// that isn't one of the built-in three, so a caller can never shadow
    /// them. This is the seam `serve_with` exposes so a product-specific
    /// method (e.g. `jobs-core`'s `pipeline/run`, the design notes
    /// milestone A6/M3) can be answered without this crate — a pure
    /// transport — knowing anything about pipelines.
    ///
    /// Responses arriving here (i.e. not claimed by `call_model`) belong to
    /// an outbound call this loop is no longer waiting on and are dropped.
    fn dispatch<F>(&mut self, message: Message, extra: &mut F) -> Result<(), BridgeError>
    where
        F: FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>>,
    {
        self.dispatch_with(message, &mut |method, params, _bridge| {
            extra(method, params)
        })
    }

    /// The real dispatcher: like [`Self::dispatch`], but `extra` also gets
    /// the bridge itself (as an [`Outbound`]) so a handler can place calls
    /// to the shell while it runs.
    fn dispatch_with<F>(&mut self, message: Message, extra: &mut F) -> Result<(), BridgeError>
    where
        F: FnMut(&str, &Value, &mut Self) -> Option<Result<Value, RpcErrorObject>>,
    {
        match message {
            Message::Request {
                id,
                method,
                mut params,
            } => {
                let scope = take_scope(&mut params);
                let outer = std::mem::replace(&mut self.scope, scope);
                let outcome = match method.as_str() {
                    "initialize" => self.handle_initialize(&params),
                    "ping" => Ok(json!({ "pong": true, "nonce": params.get("nonce").cloned() })),
                    "shutdown" => {
                        self.shutting_down = true;
                        Ok(Value::Null)
                    }
                    other => extra(other, &params, self).unwrap_or_else(|| {
                        Err(RpcErrorObject::new(
                            error_codes::METHOD_NOT_FOUND,
                            format!("unknown method '{other}'"),
                        ))
                    }),
                };
                self.scope = outer;
                let reply = match outcome {
                    Ok(result) => success_response(id, result),
                    Err(err) => error_response(id, err),
                };
                self.send(&reply)
            }
            Message::Notification { .. } => {
                // No notifications are defined yet. JSON-RPC forbids replying
                // to one regardless, so an unknown one is silently ignored.
                Ok(())
            }
            Message::Response { .. } => Ok(()),
        }
    }

    /// `dispatch` with no extra methods registered — what `serve` and
    /// `call_model`'s interleaved-request handling both use, since neither
    /// has any product-specific method of its own to offer.
    fn dispatch_builtin(&mut self, message: Message) -> Result<(), BridgeError> {
        // While an outbound call waits, inbound requests go to the
        // interleaved handler when one is registered (taken out for the
        // duration so it cannot be re-entered).
        match message {
            Message::Request { id, method, params }
                if !matches!(method.as_str(), "initialize" | "ping" | "shutdown") =>
            {
                let mut handler = self.interleaved.take();
                let mut seen = params.clone();
                take_scope(&mut seen); // a deferred request keeps its own, for its turn
                let answered = handler.as_mut().and_then(|h| h(&method, &seen));
                self.interleaved = handler;
                match answered {
                    Some(Ok(result)) => self.send(&success_response(id, result)),
                    Some(Err(err)) => self.send(&error_response(id, err)),
                    // Not one the interleaved handler answers (a second `devagent/propose` while the first waits on its model
                    // call): it waits its turn instead of failing as an unknown method.
                    None => {
                        self.deferred
                            .push_back(Message::Request { id, method, params });
                        Ok(())
                    }
                }
            }
            other => self.dispatch(other, &mut |_, _| None),
        }
    }

    /// The next message: a deferred request first, else the next frame.
    fn next(&mut self) -> Result<Recv, BridgeError> {
        match self.deferred.pop_front() {
            Some(message) => Ok(Recv::Message(message)),
            None => self.recv(),
        }
    }

    /// Run until the client sends `shutdown` or closes the pipe, answering
    /// only the built-in methods. Equivalent to `serve_with(|_, _| None)`.
    pub fn serve(&mut self) -> Result<(), BridgeError> {
        self.serve_with(|_, _| None)
    }

    /// Run until the client sends `shutdown` or closes the pipe, answering
    /// the built-in methods plus whatever `extra` recognises. `extra` is
    /// tried only for a method that isn't one of the built-in three, and
    /// only for `Request` messages.
    pub fn serve_with<F>(&mut self, mut extra: F) -> Result<(), BridgeError>
    where
        F: FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>>,
    {
        loop {
            match self.next()? {
                Recv::Eof => return Ok(()),
                Recv::HandledInvalid => continue,
                Recv::Message(message) => {
                    self.dispatch(message, &mut extra)?;
                    if self.shutting_down {
                        return Ok(());
                    }
                }
            }
        }
    }

    /// [`Self::serve_with`], except `extra` also receives the bridge as an
    /// [`Outbound`], so a handler can call out to the shell (and block for
    /// the answer) while it runs. Inbound requests that arrive during such a
    /// call go to [`Self::set_interleaved_handler`]'s handler.
    pub fn serve_with_outbound<F>(&mut self, mut extra: F) -> Result<(), BridgeError>
    where
        F: FnMut(&str, &Value, &mut dyn Outbound) -> Option<Result<Value, RpcErrorObject>>,
    {
        loop {
            match self.next()? {
                Recv::Eof => return Ok(()),
                Recv::HandledInvalid => continue,
                Recv::Message(message) => {
                    self.dispatch_with(message, &mut |m, p, bridge| extra(m, p, bridge))?;
                    if self.shutting_down {
                        return Ok(());
                    }
                }
            }
        }
    }

    /// Send an outbound `model/request` and block for its correlated
    /// response. Any inbound request that arrives first (e.g. a `ping` from
    /// the shell) is answered via the normal dispatch before this call goes
    /// back to waiting — the two paths share one read loop, so nothing sent
    /// while a model call is outstanding gets lost or reordered.
    pub fn call_model(&mut self, params: Value) -> Result<Value, BridgeError> {
        self.call_outbound("model/request", params)
    }

    fn call_outbound(&mut self, method: &str, mut params: Value) -> Result<Value, BridgeError> {
        if method == "model/request" {
            if let (Some(scope), Some(map)) = (&self.scope, params.as_object_mut()) {
                map.insert(SCOPE_KEY.into(), scope.clone());
            }
        }
        let id = self.fresh_id();
        self.send(&request(id.clone(), method, params))?;
        loop {
            match self.recv()? {
                Recv::Eof => return Err(BridgeError::Eof),
                Recv::HandledInvalid => continue,
                Recv::Message(Message::Response {
                    id: reply_id,
                    outcome,
                }) if reply_id == id => {
                    return outcome.map_err(BridgeError::RemoteError);
                }
                Recv::Message(other) => {
                    self.dispatch_builtin(other)?;
                    if self.shutting_down {
                        return Err(BridgeError::UnexpectedMessage(
                            "shutdown received while awaiting an outbound response",
                        ));
                    }
                }
            }
        }
    }
}

impl<R: Read, W: Write> Outbound for Bridge<R, W> {
    fn call(&mut self, method: &str, params: Value) -> Result<Value, BridgeError> {
        self.call_outbound(method, params)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::encode;
    use std::io::Cursor;

    fn bridge_over(input: &str) -> Bridge<Cursor<Vec<u8>>, Vec<u8>> {
        Bridge::new(Cursor::new(input.as_bytes().to_vec()), Vec::new())
    }

    fn written(bridge: &Bridge<Cursor<Vec<u8>>, Vec<u8>>) -> String {
        String::from_utf8(bridge.writer.clone()).unwrap()
    }

    #[test]
    fn initialize_matching_version_succeeds() {
        let frame = encode(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1.0.0"}}"#,
        );
        let mut bridge = bridge_over(&frame);
        bridge.serve().unwrap();
        let out = written(&bridge);
        assert!(out.contains("\"protocolVersion\":\"1.0.0\""));
        assert!(!out.contains("\"error\""));
    }

    #[test]
    fn initialize_mismatched_version_is_a_clear_error() {
        let frame = encode(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"0.9.0"}}"#,
        );
        let mut bridge = bridge_over(&frame);
        bridge.serve().unwrap();
        let out = written(&bridge);
        assert!(out.contains("\"error\""));
        assert!(out.contains("protocol version mismatch"));
        assert!(out.contains("-32000"));
    }

    #[test]
    fn ping_echoes_its_nonce() {
        let frame = encode(r#"{"jsonrpc":"2.0","id":9,"method":"ping","params":{"nonce":42}}"#);
        let mut bridge = bridge_over(&frame);
        bridge.serve().unwrap();
        let out = written(&bridge);
        assert!(out.contains("\"pong\":true"));
        assert!(out.contains("\"nonce\":42"));
    }

    #[test]
    fn shutdown_ends_the_serve_loop() {
        let mut bytes = encode(r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","params":{}}"#);
        // A ping after shutdown should never be read.
        bytes.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}"#,
        ));
        let mut bridge = bridge_over(&bytes);
        bridge.serve().unwrap();
        assert!(bridge.is_shutting_down());
        let out = written(&bridge);
        assert!(!out.contains("\"pong\""));
    }

    #[test]
    fn unknown_method_gets_method_not_found() {
        let frame = encode(r#"{"jsonrpc":"2.0","id":1,"method":"bogus","params":{}}"#);
        let mut bridge = bridge_over(&frame);
        bridge.serve().unwrap();
        let out = written(&bridge);
        assert!(out.contains("-32601"));
    }

    #[test]
    fn call_model_sends_a_request_and_returns_the_correlated_result() {
        // The Cursor plays the role of "what the shell sends back": a
        // response to outbound id 1.
        let canned = encode(r#"{"jsonrpc":"2.0","id":1,"result":{"text":"hi"}}"#);
        let mut bridge = bridge_over(&canned);
        let result = bridge.call_model(json!({"prompt": "hello"})).unwrap();
        assert_eq!(result, json!({"text": "hi"}));

        let out = written(&bridge);
        assert!(out.contains("\"method\":\"model/request\""));
        assert!(out.contains("\"prompt\":\"hello\""));
    }

    #[test]
    fn call_model_propagates_a_remote_error() {
        let canned =
            encode(r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"no quota"}}"#);
        let mut bridge = bridge_over(&canned);
        let err = bridge.call_model(json!({})).unwrap_err();
        match err {
            BridgeError::RemoteError(e) => assert_eq!(e.message, "no quota"),
            other => panic!("expected RemoteError, got {other:?}"),
        }
    }

    #[test]
    fn call_model_answers_interleaved_requests_before_returning() {
        // A ping arrives before the model response — it must be answered
        // (and not mistaken for the correlated reply) before call_model
        // returns the model result.
        let mut canned = encode(r#"{"jsonrpc":"2.0","id":100,"method":"ping","params":{}}"#);
        canned.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":1,"result":{"text":"ok"}}"#,
        ));
        let mut bridge = bridge_over(&canned);
        let result = bridge.call_model(json!({})).unwrap();
        assert_eq!(result, json!({"text": "ok"}));

        let out = written(&bridge);
        // Both the outbound model/request and the pong for the interleaved
        // ping must have been written, model/request first.
        let model_pos = out.find("model/request").unwrap();
        let pong_pos = out.find("pong").unwrap();
        assert!(model_pos < pong_pos);
    }

    #[test]
    fn a_model_call_carries_the_scope_of_the_request_that_led_to_it_and_no_handler_sees_it() {
        // two requests of two tickets, the second arriving while the first waits on its model; a third with no ticket
        let mut canned = encode(
            r#"{"jsonrpc":"2.0","id":10,"method":"work","params":{"n":1,"_scope":{"ticket":"ABC-1"}}}"#,
        );
        canned.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":11,"method":"work","params":{"n":2,"_scope":{"ticket":"ABC-2","kind":"review"}}}"#,
        ));
        canned.push_str(&encode(r#"{"jsonrpc":"2.0","id":1,"result":{"text":"a"}}"#));
        canned.push_str(&encode(r#"{"jsonrpc":"2.0","id":2,"result":{"text":"b"}}"#));
        canned.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":12,"method":"work","params":{"n":3}}"#,
        ));
        canned.push_str(&encode(r#"{"jsonrpc":"2.0","id":3,"result":{"text":"c"}}"#));
        let mut bridge = bridge_over(&canned);
        let mut seen = Vec::new();
        bridge
            .serve_with_outbound(|m, p, out| {
                (m == "work").then(|| {
                    seen.push(p.clone());
                    out.call("model/request", json!({ "prompt": "x" }))
                        .map_err(|e| RpcErrorObject::new(-1, e.to_string()))
                })
            })
            .unwrap();
        assert_eq!(seen, vec![json!({"n":1}), json!({"n":2}), json!({"n":3})]);
        let out = written(&bridge);
        let scopes: Vec<Value> = out
            .split("Content-Length")
            .filter_map(|f| f.find('{').map(|i| &f[i..]))
            .filter_map(|b| serde_json::from_str::<Value>(b.trim()).ok())
            .filter(|v| v["method"] == "model/request")
            .map(|v| v["params"]["_scope"].clone())
            .collect();
        assert_eq!(
            scopes,
            vec![
                json!({"ticket":"ABC-1"}),
                json!({"ticket":"ABC-2","kind":"review"}),
                Value::Null
            ]
        );
    }

    #[test]
    fn a_request_arriving_during_an_outbound_call_waits_its_turn_instead_of_failing() {
        // Two `devagent/propose` at once (the team writer): the second arrives while the first waits on its model call.
        let mut canned = encode(r#"{"jsonrpc":"2.0","id":10,"method":"work","params":{"n":1}}"#);
        canned.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":11,"method":"work","params":{"n":2}}"#,
        ));
        canned.push_str(&encode(r#"{"jsonrpc":"2.0","id":1,"result":{"text":"a"}}"#));
        canned.push_str(&encode(r#"{"jsonrpc":"2.0","id":2,"result":{"text":"b"}}"#));
        let mut bridge = bridge_over(&canned);
        bridge.set_interleaved_handler(|m, _| (m == "control/stopAll").then(|| Ok(json!({}))));
        bridge
            .serve_with_outbound(|m, p, out| {
                (m == "work").then(|| {
                    let r = out
                        .call("model/request", json!({}))
                        .map_err(|e| RpcErrorObject::new(-1, e.to_string()))?;
                    Ok(json!({ "n": p["n"], "model": r["text"] }))
                })
            })
            .unwrap();
        let out = written(&bridge);
        assert!(!out.contains("unknown method"), "{out}");
        let first = out
            .find(r#""id":10,"result":{"model":"a","n":1}"#)
            .expect("the first answered with its model call");
        let second = out
            .find(r#""id":11,"result":{"model":"b","n":2}"#)
            .expect("the second answered after it, with its own");
        assert!(first < second);
    }

    #[test]
    fn a_control_request_during_an_outbound_call_is_still_answered_at_once() {
        let mut canned = encode(r#"{"jsonrpc":"2.0","id":10,"method":"work","params":{}}"#);
        canned.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":11,"method":"control/stopAll","params":{}}"#,
        ));
        canned.push_str(&encode(r#"{"jsonrpc":"2.0","id":1,"result":{"text":"a"}}"#));
        let mut bridge = bridge_over(&canned);
        bridge.set_interleaved_handler(|m, _| {
            (m == "control/stopAll").then(|| Ok(json!({"stopped": true})))
        });
        bridge
            .serve_with_outbound(|m, _, out| {
                (m == "work").then(|| {
                    out.call("model/request", json!({}))
                        .map_err(|e| RpcErrorObject::new(-1, e.to_string()))
                })
            })
            .unwrap();
        let out = written(&bridge);
        assert!(
            out.find(r#""stopped":true"#).unwrap() < out.find(r#""id":10"#).unwrap(),
            "control answered before the work finished: {out}"
        );
    }

    #[test]
    fn call_model_errors_on_eof_before_a_response_arrives() {
        let mut bridge = bridge_over("");
        let err = bridge.call_model(json!({})).unwrap_err();
        assert!(matches!(err, BridgeError::Eof));
    }

    #[test]
    fn serve_with_answers_a_registered_extra_method() {
        let frame = encode(r#"{"jsonrpc":"2.0","id":1,"method":"custom/echo","params":{"x":1}}"#);
        let mut bridge = bridge_over(&frame);
        bridge
            .serve_with(|method, params| (method == "custom/echo").then(|| Ok(params.clone())))
            .unwrap();
        let out = written(&bridge);
        assert!(out.contains("\"x\":1"));
        assert!(!out.contains("\"error\""));
    }

    #[test]
    fn serve_with_still_falls_back_to_method_not_found_for_unregistered_methods() {
        let frame = encode(r#"{"jsonrpc":"2.0","id":1,"method":"custom/nope","params":{}}"#);
        let mut bridge = bridge_over(&frame);
        bridge.serve_with(|_, _| None).unwrap();
        let out = written(&bridge);
        assert!(out.contains("-32601"));
    }

    #[test]
    fn serve_with_never_lets_extra_shadow_a_builtin_method() {
        let frame = encode(r#"{"jsonrpc":"2.0","id":1,"method":"ping","params":{"nonce":7}}"#);
        let mut bridge = bridge_over(&frame);
        bridge
            .serve_with(|_, _| Some(Err(RpcErrorObject::new(-1, "should never be called"))))
            .unwrap();
        let out = written(&bridge);
        assert!(out.contains("\"pong\":true"));
        assert!(!out.contains("should never be called"));
    }

    #[test]
    fn serve_with_outbound_lets_a_handler_call_out_and_use_the_answer() {
        let mut bytes = encode(r#"{"jsonrpc":"2.0","id":5,"method":"live/run","params":{}}"#);
        bytes.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":1,"result":{"answer":42}}"#,
        ));
        let mut bridge = bridge_over(&bytes);
        bridge
            .serve_with_outbound(|method, _params, out| {
                (method == "live/run").then(|| {
                    out.call("ticket/get", json!({"ticket_id": "T-1"}))
                        .map_err(|e| RpcErrorObject::new(-1, e.to_string()))
                })
            })
            .unwrap();
        let out = written(&bridge);
        assert!(out.contains("\"method\":\"ticket/get\""));
        assert!(out.contains("\"answer\":42"));
        assert!(!out.contains("\"error\""));
    }

    #[test]
    fn an_interleaved_handler_answers_requests_that_arrive_during_an_outbound_call() {
        let mut bytes = encode(r#"{"jsonrpc":"2.0","id":5,"method":"live/run","params":{}}"#);
        bytes.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":6,"method":"control/status","params":{}}"#,
        ));
        bytes.push_str(&encode(r#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#));
        let mut bridge = bridge_over(&bytes);
        bridge.set_interleaved_handler(|method, _| {
            (method == "control/status").then(|| Ok(json!({"stopped": false})))
        });
        bridge
            .serve_with_outbound(|method, _params, out| {
                (method == "live/run").then(|| {
                    out.call("agent/poll", json!({}))
                        .map_err(|e| RpcErrorObject::new(-1, e.to_string()))
                })
            })
            .unwrap();
        let out = written(&bridge);
        assert!(
            out.contains("\"stopped\":false"),
            "interleaved reply missing: {out}"
        );
        assert!(!out.contains("-32601"));
    }

    #[test]
    fn without_an_interleaved_handler_an_extra_method_during_a_call_is_method_not_found() {
        let mut bytes = encode(r#"{"jsonrpc":"2.0","id":5,"method":"live/run","params":{}}"#);
        bytes.push_str(&encode(
            r#"{"jsonrpc":"2.0","id":6,"method":"control/status","params":{}}"#,
        ));
        bytes.push_str(&encode(r#"{"jsonrpc":"2.0","id":1,"result":{}}"#));
        let mut bridge = bridge_over(&bytes);
        bridge
            .serve_with_outbound(|method, _params, out| {
                (method == "live/run").then(|| {
                    out.call("x", json!({}))
                        .map_err(|e| RpcErrorObject::new(-1, e.to_string()))
                })
            })
            .unwrap();
        assert!(written(&bridge).contains("-32601"));
    }
}
