import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { answersLocally, isLoopbackUrl } from './localHttp.js';

test('isLoopbackUrl: only this machine over http(s)', () => {
  for (const u of ['http://localhost:3000/', 'https://localhost', 'http://127.0.0.1:8080/x', 'http://[::1]:5173/', 'http://0.0.0.0:80', 'HTTP://LOCALHOST/']) assert.equal(isLoopbackUrl(u), true, u);
  for (const u of ['http://localhost.evil.com/', 'http://127.0.0.1.nip.io/', 'http://127.0.0.1@evil.com/', 'http://evil.com/?x=localhost', 'http://user:pw@localhost/', 'http://localhost:pw@localhost/', 'file:///etc/passwd', 'ws://localhost:1/', 'localhost:3000', 'not a url', '', 'http://']) assert.equal(isLoopbackUrl(u), false, u);
});

test('answersLocally: no request at all for a remote address', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls++;
    return Promise.resolve(new Response('x'));
  }) as typeof fetch;
  try {
    assert.equal(await answersLocally('http://example.com/', 100), false);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = real;
  }
});

test('answersLocally: a local server answers, a redirect is not followed, ok() decides', async () => {
  let hits = 0;
  const srv = createServer((req, res) => {
    hits++;
    if (req.url === '/go') {
      res.writeHead(302, { Location: 'http://example.invalid/' });
      res.end();
    } else if (req.url === '/boom') {
      res.writeHead(500);
      res.end();
    } else res.end('ok');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    assert.equal(await answersLocally(`${base}/`, 2000), true);
    assert.equal(await answersLocally(`${base}/go`, 2000, (s) => s === 302), true);
    assert.equal(await answersLocally(`${base}/boom`, 2000, (s) => s < 500), false);
    assert.equal(hits, 3);
  } finally {
    srv.close();
  }
  assert.equal(await answersLocally(`${base}/`, 500), false);
});
