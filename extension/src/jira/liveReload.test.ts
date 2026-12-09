// Meets stage J: a changed `jobs.jira.url`, a stored token or a changed proxy resets the Jira client, and the NEXT call uses the
// new address and token (no reload of the window).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { kindsOf, LiveReload } from '../live/reload.js';
import { buildJiraChain, JIRA_PAT_SECRET_KEY, jiraSecretSource } from './credentials.js';
import { createJiraClient } from './factory.js';

const ok: HttpResponse = { status: 200, text: JSON.stringify({ name: 'a', displayName: 'A' }), headers: { 'content-type': 'application/json' } };

function rig(env: Record<string, string> = {}) {
  const seen: HttpRequest[] = [];
  const transport: HttpTransport = { send: async (r) => (seen.push(r), ok) };
  const secrets = new Map<string, string>([[JIRA_PAT_SECRET_KEY, 'tok-1']]);
  const settings = { url: 'https://one.example.test/jira', user: '' };
  const jira = createJiraClient({ env, url: () => settings.url, user: () => settings.user, secrets: { get: async (k) => secrets.get(k) }, transport, sleep: async () => undefined });
  const reload = new LiveReload({ jira, signal: () => undefined });
  return { jira, reload, seen, secrets, settings };
}

test('a configuration event for jobs.jira is a "jira" change', () => {
  assert.ok(kindsOf((s) => s === 'jobs.jira').includes('jira'));
});

test('a changed jobs.jira.url is used by the next call after the settings event', async () => {
  const r = rig();
  await r.jira.myself();
  r.settings.url = 'https://two.example.test';
  await r.reload.settingsChanged(['jira']);
  await r.jira.myself();
  assert.equal(r.seen[0]!.url, 'https://one.example.test/jira/rest/api/2/myself');
  assert.equal(r.seen[1]!.url, 'https://two.example.test/rest/api/2/myself');
});

test('a stored token is used by the next call after the credential event; before it, the remembered one is', async () => {
  const r = rig();
  await r.jira.myself();
  r.secrets.set(JIRA_PAT_SECRET_KEY, 'tok-2');
  await r.jira.myself();
  assert.equal(r.seen[1]!.headers!.authorization, 'Bearer tok-1');
  await r.reload.credentialsChanged('jira');
  await r.jira.myself();
  assert.equal(r.seen[2]!.headers!.authorization, 'Bearer tok-2');
});

test('a proxy change resets the client too (a wrong-proxy failure is not remembered)', async () => {
  let resets = 0;
  const reload = new LiveReload({ jira: { reset: () => void resets++ }, signal: () => undefined });
  await reload.settingsChanged(['network']);
  await reload.settingsChanged(['jira']);
  await reload.credentialsChanged('jira');
  await reload.mcpConfigChanged();
  assert.equal(resets, 4);
});

test('JOBS_JIRA_PAT (headless) wins over the stored token; JOBS_JIRA_URL is the fallback address', async () => {
  const seen: HttpRequest[] = [];
  const jira = createJiraClient({ env: { JOBS_JIRA_PAT: 'env-tok', JOBS_JIRA_URL: 'http://127.0.0.1:9' }, secrets: { get: async () => 'stored' }, transport: { send: async (r) => (seen.push(r), ok) } });
  await jira.myself();
  assert.equal(seen[0]!.url, 'http://127.0.0.1:9/rest/api/2/myself');
  assert.equal(seen[0]!.headers!.authorization, 'Bearer env-tok');
  assert.equal(jira.sourceOf(), 'env');
});

test('the chain helper keeps only the sources it was given', async () => {
  const chain = buildJiraChain({ secret: jiraSecretSource({ get: async () => 'x' }) });
  assert.equal((await chain.resolve('h'))?.source, 'secret');
});
