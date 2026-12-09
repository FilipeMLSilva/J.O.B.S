#!/usr/bin/env node
// A minimal JSON-RPC fixture standing in for jobs-core, used only by
// sidecarManager.test.ts so M2's spawn/handshake/restart/model-callback
// logic can be exercised fast and deterministically without the real Rust
// binary — that binary is what sidecarIntegration.test.ts (M3) spawns
// instead. Mirrors jobs-bridge's wire format exactly: Content-Length framed
// JSON-RPC 2.0 over stdio (jobs-bridge/src/frame.rs, jobs-bridge/src/bridge.rs).
//
// FIXTURE_PROTOCOL_VERSION lets a test simulate a sidecar speaking a
// different protocol version, to exercise the handshake's mismatch path.
// The `debug/triggerModelRequest` method lets a test exercise the outbound
// `model/request` callback the same way jobs-bridge's `call_model` does:
// this fixture sends `model/request` to the client, waits for the
// correlated response, and relays it back as the result of the original call.

const PROTOCOL_VERSION = process.env.FIXTURE_PROTOCOL_VERSION ?? '1.0.0';

let buffer = Buffer.alloc(0);
let nextOutboundId = 1;
const pendingDebugRequests = new Map();

function writeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function handle(message) {
  const { id, method, params } = message;

  if (method === undefined) {
    // A response to one of our own outbound calls (model/request).
    const originalId = pendingDebugRequests.get(message.id);
    if (originalId !== undefined) {
      pendingDebugRequests.delete(message.id);
      writeFrame({ jsonrpc: '2.0', id: originalId, result: message.result ?? null, error: message.error });
    }
    return;
  }

  if (method === 'initialize') {
    if (params && params.protocolVersion === PROTOCOL_VERSION) {
      writeFrame({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION } });
    } else {
      writeFrame({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: `protocol version mismatch: client sent '${params && params.protocolVersion}', server speaks '${PROTOCOL_VERSION}'`,
        },
      });
    }
    return;
  }

  if (method === 'ping') {
    writeFrame({ jsonrpc: '2.0', id, result: { pong: true, nonce: params ? params.nonce : undefined } });
    return;
  }

  if (method === 'debug/triggerModelRequest') {
    const outboundId = nextOutboundId++;
    pendingDebugRequests.set(outboundId, id);
    writeFrame({ jsonrpc: '2.0', id: outboundId, method: 'model/request', params: params ?? { prompt: 'debug' } });
    return;
  }

  if (method === 'shutdown') {
    writeFrame({ jsonrpc: '2.0', id, result: null });
    process.exit(0);
  }

  writeFrame({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method '${method}'` } });
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString('ascii');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      buffer = Buffer.alloc(0);
      return;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + length;
    if (buffer.length < bodyEnd) return;
    const body = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
    buffer = buffer.subarray(bodyEnd);
    try {
      handle(JSON.parse(body));
    } catch {
      // Malformed input is not this fixture's concern; jobs-bridge's own
      // parse-error handling is tested in Rust.
    }
  }
});

process.stdin.on('end', () => process.exit(0));
