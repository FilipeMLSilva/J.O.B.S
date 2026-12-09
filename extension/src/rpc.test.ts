import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, FrameDecoder, JsonRpcConnection, RpcError } from './rpc.js';

test('FrameDecoder decodes a single frame delivered whole', () => {
  const bodies: string[] = [];
  const decoder = new FrameDecoder((body) => bodies.push(body));
  decoder.feed(encodeFrame('{"a":1}'));
  assert.deepEqual(bodies, ['{"a":1}']);
});

test('FrameDecoder decodes a frame split across many feeds', () => {
  const bodies: string[] = [];
  const decoder = new FrameDecoder((body) => bodies.push(body));
  const framed = encodeFrame('{"hello":"world"}');
  for (let i = 0; i < framed.length; i++) {
    decoder.feed(framed.subarray(i, i + 1));
  }
  assert.deepEqual(bodies, ['{"hello":"world"}']);
});

test('FrameDecoder decodes two back-to-back frames from one chunk', () => {
  const bodies: string[] = [];
  const decoder = new FrameDecoder((body) => bodies.push(body));
  decoder.feed(Buffer.concat([encodeFrame('{"a":1}'), encodeFrame('{"a":2}')]));
  assert.deepEqual(bodies, ['{"a":1}', '{"a":2}']);
});

/** Two connections wired directly to each other's `feed`, no process involved. */
function connectedPair(): [JsonRpcConnection, JsonRpcConnection] {
  let b: JsonRpcConnection;
  const a: JsonRpcConnection = new JsonRpcConnection({ write: (chunk) => b.feed(chunk) });
  b = new JsonRpcConnection({ write: (chunk) => a.feed(chunk) });
  return [a, b];
}

test('sendRequest resolves with the result the handler returns', async () => {
  const [a, b] = connectedPair();
  b.onRequest('model/request', (params) => ({ text: `stub:${(params as { prompt: string }).prompt}` }));
  const result = await a.sendRequest<{ text: string }>('model/request', { prompt: 'hi' });
  assert.equal(result.text, 'stub:hi');
});

test('an unregistered method rejects with RpcError -32601', async () => {
  const [a] = connectedPair();
  await assert.rejects(a.sendRequest('bogus', {}), (err: unknown) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.code, -32601);
    return true;
  });
});

test('a handler that throws produces an RpcError -32603 on the caller side', async () => {
  const [a, b] = connectedPair();
  b.onRequest('boom', () => {
    throw new Error('kaboom');
  });
  await assert.rejects(a.sendRequest('boom', {}), (err: unknown) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.code, -32603);
    assert.equal(err.message, 'kaboom');
    return true;
  });
});

test('sendNotification never expects nor gets a reply', async () => {
  const [a, b] = connectedPair();
  let received: unknown;
  b.onRequest('should-not-be-called', () => {
    throw new Error('notifications must not be dispatched as requests');
  });
  a.sendNotification('log', { line: 'hello' });
  // Give the (synchronous-in-practice) pipe a turn to deliver, then confirm
  // there is nothing pending and nothing blew up.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(a.pendingCount, 0);
  assert.equal(received, undefined);
});

test('close() rejects every outstanding request', async () => {
  // A connection with no peer at all — nothing will ever answer this call,
  // which is exactly the "sidecar died mid-request" case close() exists for.
  const conn = new JsonRpcConnection({ write: () => {} });
  const pending = conn.sendRequest('never-answered', {});
  conn.close(new Error('sidecar died'));
  await assert.rejects(pending, /sidecar died/);
});

test('many concurrent requests each resolve with their own matching result', async () => {
  const [a, b] = connectedPair();
  b.onRequest('echo', (params) => params);
  const calls = Array.from({ length: 50 }, (_, i) => a.sendRequest<{ n: number }>('echo', { n: i }));
  const results = await Promise.all(calls);
  results.forEach((result, i) => assert.equal(result.n, i));
});
