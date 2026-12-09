import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfluenceHtmlError } from './errors.js';
import { FakeConfluence } from './fakeConfluence.js';
import { testConfluenceConnection } from './connection.js';
import { detectConfluenceContext, proveConfluence } from './wizardStep.js';

test('detectConfluenceContext retries with /confluence after a web page, and says which address answered', async () => {
  const answering = 'https://c.example.test/confluence';
  const out = await detectConfluenceContext((url) => new FakeConfluence({ url, fail: url === answering ? {} : { ping: new ConfluenceHtmlError('c.example.test', 200) } }), 'https://c.example.test/');
  assert.equal(out.url, answering);
  assert.deepEqual(out.tried, ['https://c.example.test', answering]);
  assert.match(out.note.text, /not at https:\/\/c\.example\.test/);
});

test('detectConfluenceContext stops on a refused token and reports html when the page never goes away', async () => {
  const bad = await detectConfluenceContext((url) => new FakeConfluence({ url, fail: { ping: new Error('HTTP 401') } }), 'https://c.example.test');
  assert.equal(bad.tried.length, 1);
  assert.equal(bad.note.ok, false);
  const html = await detectConfluenceContext((url) => new FakeConfluence({ url, fail: { ping: new ConfluenceHtmlError('c', 200) } }), 'https://c.example.test');
  assert.equal(html.html, true);
});

test('testConfluenceConnection: ok chain, a missing space, a failing token', async () => {
  const ok = await testConfluenceConnection(new FakeConfluence(), ['ABC']);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.steps.map((s) => s.id), ['server', 'myself', 'project']);
  const missing = await testConfluenceConnection(new FakeConfluence(), ['ZZZ']);
  assert.equal(missing.ok, false);
  assert.equal(missing.user, 'fake.user');
  const noTok = await testConfluenceConnection(new FakeConfluence({ fail: { currentUser: new Error('refused') } }));
  assert.equal(noTok.steps.at(-1)!.ok, false);
});

test('proveConfluence reports the wizard proof shape', async () => {
  const p = await proveConfluence(new FakeConfluence(), ['ABC']);
  assert.deepEqual({ stepId: p.stepId, proofId: p.proofId, ok: p.ok }, { stepId: 'confluence', proofId: 'confluence-list-spaces', ok: true });
  assert.match(p.detail, /Fake User/);
});
