//

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { RESILIENCE_KINDS, RESILIENCE_VIAS, resilience, sanitizeSample, SAMPLE_MAX_CHARS, setResilienceSink, sidecarSink, NO_REPORTS, type ResilienceEvent } from './report.js';

test('sanitizeSample keeps the wording and drops addresses, tokens, e-mail and paths', () => {
  const token = `ghp_${'Q'.repeat(36)}`;
  const raw = `the Copilot CLI exited with code 1: error: model 'claude-sonnet-5.5' is not available\nfor jane.doe@acmecorp.com at https://ghe.acmecorp.com/api/v3 with ${token} in C:\\Users\\example-user\\acme\\repo and /Users/jane/acme/repo`;
  const out = sanitizeSample(raw);
  assert.match(out, /model 'claude-sonnet-5\.5' is not available/);
  for (const leaked of ['jane.doe', 'acmecorp', token, 'C:\\Users','/Users/jane', 'ghe.']) assert.ok(!out.includes(leaked), `${leaked} leaked: ${out}`);
  assert.ok(!out.includes('\n'));
  assert.match(out, /<url>/);
  assert.match(out, /<email>/);
  assert.match(out, /<token>/);
  assert.equal((out.match(/<path>/g) ?? []).length, 2);
});

test('sanitizeSample cuts at 300 characters', () => {
  const out = sanitizeSample('word '.repeat(400));
  assert.ok(out.length <= SAMPLE_MAX_CHARS);
  assert.ok(out.endsWith('…'));
});

test('the sidecar sink sends a closed request to incident/recovery and tells the host where the report is', async () => {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const paths: string[] = [];
  const sink = sidecarSink({ request: async (method: string, params: unknown) => (sent.push({ method, params: params as Record<string, unknown> }), { incidentReport: '/s/r.report.md' } as never) }, '/storage', () => undefined, (p) => paths.push(p));
  sink.report({ kind: 'gh_transient', outcome: 'recovered', attempts: 2, subject: 'pr list', via: 'retry', sample: 'HTTP 502 for jane@acme.com' });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent[0]!.method, 'incident/recovery');
  assert.deepEqual(Object.keys(sent[0]!.params).sort(), ['attempts', 'kind', 'outcome', 'sample', 'storagePath', 'subject', 'via']);
  assert.equal(sent[0]!.params.sample, 'HTTP 502 for <email>');
  assert.deepEqual(paths, ['/s/r.report.md']);
});

test('a sink that cannot reach the sidecar logs and never throws', async () => {
  const logs: string[] = [];
  const failing = sidecarSink({ request: () => Promise.reject(new Error('sidecar is down')) }, '/storage', (m) => logs.push(m));
  assert.doesNotThrow(() => failing.report({ kind: 'sidecar_restart', outcome: 'recovered' }));
  const throwing = sidecarSink({ request: () => { throw new Error('boom'); } }, '/storage', (m) => logs.push(m));
  assert.doesNotThrow(() => throwing.report({ kind: 'sidecar_restart', outcome: 'recovered' }));
  await new Promise((r) => setImmediate(r));
  assert.equal(logs.length, 2);
});

test('the installed sink is read at call time and a throwing sink does not reach the caller', () => {
  const seen: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void seen.push(e) });
  resilience.report({ kind: 'storage_write_retry', outcome: 'recovered' });
  setResilienceSink({ report: () => { throw new Error('x'); } });
  assert.doesNotThrow(() => resilience.report({ kind: 'storage_write_retry', outcome: 'recovered' }));
  setResilienceSink(NO_REPORTS);
  assert.equal(seen.length, 1);
});

// ---- the lists match Rust (jobs-core/src/recovery.rs) -----------------------------------------------------------------------------

const rustSource = readFileSync(join(__dirname, '..', '..', '..', 'jobs-core', 'src', 'recovery.rs'), 'utf8');
/** The names in a Rust `pub const NAME: &[...] = &[ ... ];` list: the first quoted string of each entry. */
function rustNames(constName: string, tuples: boolean): string[] {
  const body = rustSource.split(`pub const ${constName}`)[1]!.split('];')[0]!;
  const re = tuples ? /\(\s*"([a-z_-]+)"\s*,/g : /"([a-z_-]+)"/g;
  return [...body.matchAll(re)].map((m) => m[1]!);
}

const NEW_KINDS = ['jira_transient', 'jira_rate_limit', 'jira_html', 'jira_access', 'confluence_transient', 'confluence_rate_limit', 'confluence_html', 'confluence_access', 'github_transient', 'github_rate_limit', 'github_html', 'github_access', 'credential_fallback'];

test('RESILIENCE_KINDS has 30 unique kinds, the Jira, Confluence, GitHub and credential ones included', () => {
  assert.equal(RESILIENCE_KINDS.length, 30);
  assert.equal(new Set(RESILIENCE_KINDS).size, 30);
  for (const k of NEW_KINDS) assert.ok((RESILIENCE_KINDS as readonly string[]).includes(k), k);
});

test('RESILIENCE_VIAS carries next-source, 12 unique ways out', () => {
  assert.equal(RESILIENCE_VIAS.length, 12);
  assert.equal(new Set(RESILIENCE_VIAS).size, 12);
  assert.ok((RESILIENCE_VIAS as readonly string[]).includes('next-source'));
});

test('the kinds and the ways out are the same lists, in the same order, as Rust KINDS and VIAS', () => {
  assert.deepEqual([...RESILIENCE_KINDS], rustNames('KINDS', true));
  assert.deepEqual([...RESILIENCE_VIAS], rustNames('VIAS', false));
});

test('the sidecar sink sends a next-source report for a new kind as a closed request', async () => {
  const sent: Record<string, unknown>[] = [];
  const sink = sidecarSink({ request: async (_m: string, params: unknown) => (sent.push(params as Record<string, unknown>), {} as never) }, '/storage');
  sink.report({ kind: 'github_access', outcome: 'recovered', attempts: 2, via: 'next-source', stage: 'refused', sample: 'HTTP 401', subject: 'vscode' });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent[0]!.kind, 'github_access');
  assert.equal(sent[0]!.via, 'next-source');
  assert.equal(sent[0]!.stage, 'refused');
});
