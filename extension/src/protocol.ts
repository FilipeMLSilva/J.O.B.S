// The protocol version this build of the extension speaks. It must match
// jobs-bridge's `PROTOCOL_VERSION` constant (jobs-bridge/src/bridge.rs)
// exactly, or the `initialize` handshake in sidecarManager.ts fails on
// purpose rather than talking past a mismatched sidecar. There is no shared
// build artifact between the Rust and TS sides yet, so a version bump on
// either side needs a matching bump on the other (the design notes, A2).
export const PROTOCOL_VERSION = '1.0.0';
