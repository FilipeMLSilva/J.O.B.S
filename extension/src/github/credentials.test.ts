// CredentialChain.onFallback: announced once per host and source, never with a host or a token (T3 of the 2.0.0 tech-debt tests).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialChain, type CredentialSourceName, type TokenSource } from './credentials.js';

const HOST = 'ghe.example.test';
const source = (name: CredentialSourceName, ...tokens: (string | undefined)[]): TokenSource => {
  let n = 0;
  return { name, get: async () => tokens[Math.min(n++, tokens.length - 1)] };
};

function chain(sources: TokenSource[]) {
  const told: { source: CredentialSourceName; refused: boolean }[] = [];
  return { c: new CredentialChain(sources, (i) => void told.push(i)), told };
}

test('fallback: gh serving is announced once (refused false), and not again for the same host', async () => {
  const { c, told } = chain([source('env', undefined), source('gh', 'tok-gh', 'tok-gh-2')]);
  assert.equal((await c.resolve(HOST))?.source, 'gh');
  c.invalidate(HOST);
  assert.equal((await c.resolve(HOST))?.token, 'tok-gh-2', 'gh gives a new token after the refusal');
  assert.deepEqual(told, [{ source: 'gh', refused: false }]);
});

test('fallback: a later source after a refused earlier one is announced once with refused true', async () => {
  const { c, told } = chain([source('vscode', 'stale'), source('secret', 'pat')]);
  const first = (await c.resolve(HOST))!;
  assert.equal(first.source, 'vscode');
  assert.deepEqual(told, []);
  const second = await c.refresh(HOST, first);
  assert.equal(second?.source, 'secret');
  assert.deepEqual(told, [{ source: 'secret', refused: true }]);
  // the same source for the same host is not announced twice in the episode
  c.invalidate(HOST);
  await c.resolve(HOST);
  assert.equal(told.length, 1);
});

test('fallback: env serving first is not a fallback, nor is any first source that is not gh', async () => {
  const a = chain([source('env', 'tok'), source('gh', 'other')]);
  await a.c.resolve(HOST);
  const b = chain([source('vscode', 'tok'), source('secret', 'other')]);
  await b.c.resolve(HOST);
  assert.deepEqual(a.told, []);
  assert.deepEqual(b.told, []);
});

test('fallback: reset lets the same source be announced again', async () => {
  const { c, told } = chain([source('gh', 'tok')]);
  await c.resolve(HOST);
  c.reset();
  await c.resolve(HOST);
  assert.equal(told.length, 2);
});

test('fallback: reset of one host re-opens that host only', async () => {
  const { c, told } = chain([source('gh', 'tok')]);
  await c.resolve(HOST);
  await c.resolve('other.example.test');
  assert.equal(told.length, 2);
  c.reset(HOST);
  await c.resolve(HOST);
  await c.resolve('other.example.test'); // cached, nothing new
  assert.equal(told.length, 3);
});

test('fallback: the cached credential does not announce again on later resolves', async () => {
  const { c, told } = chain([source('gh', 'tok')]);
  await c.resolve(HOST);
  await c.resolve(HOST);
  await c.resolve(HOST);
  assert.equal(told.length, 1);
});

test('fallback: a throwing callback does not break resolve', async () => {
  const c = new CredentialChain([source('gh', 'tok')], () => {
    throw new Error('reporter broke');
  });
  assert.deepEqual(await c.resolve(HOST), { token: 'tok', source: 'gh' });
});

test('fallback: the announcement carries the source name and the flag only, no host and no token', async () => {
  const { c, told } = chain([source('gh', 'ghp_SECRETTOKEN123')]);
  await c.resolve(HOST);
  assert.deepEqual(Object.keys(told[0]!).sort(), ['refused', 'source']);
  assert.doesNotMatch(JSON.stringify(told), /SECRET|ghe\.example/);
});
