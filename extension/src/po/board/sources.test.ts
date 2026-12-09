// The sources of a dispatched draft: pasted text, a Jira ticket, a Confluence page. Read only, refusals in words.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeSourcePort } from './sources.js';

const jira = (fields: Record<string, unknown> | Error) => ({
  issue: async (key: string) => {
    if (fields instanceof Error) throw fields;
    return { key, fields };
  },
});
const page = (body: string) => ({
  view: async (ref: string) => ({ id: '123', title: 'Returns policy', url: 'https://c.example/p/123', version: 4, spaceKey: 'SHOP', body, ref }) as never,
  search: async () => [],
});

test('a ticket: its description is the source, its summary when it has none; a bad key or an unreadable ticket says so and reads nothing else', async () => {
  const a = await makeSourcePort({ jira: jira({ summary: 'Guest checkout', description: '- One\n- Two' }) }).read('ticket', 'shop-12');
  assert.ok(a.ok && a.text === '- One\n- Two' && /^SHOP-12: Guest checkout/.test(a.label ?? ''));
  const b = await makeSourcePort({ jira: jira({ summary: 'Only a title', description: '' }) }).read('ticket', 'SHOP-13');
  assert.ok(b.ok && b.text === 'Only a title');
  const bad = await makeSourcePort({ jira: jira({}) }).read('ticket', 'not a key');
  assert.ok(!bad.ok && /is not a Jira ticket key/.test(bad.message));
  const down = await makeSourcePort({ jira: jira(new Error('timeout')) }).read('ticket', 'SHOP-12');
  assert.ok(!down.ok && /could not be read \(timeout\)/.test(down.message));
  const empty = await makeSourcePort({ jira: jira({ summary: '', description: '' }) }).read('ticket', 'SHOP-12');
  assert.ok(!empty.ok && /no text to draft from/.test(empty.message));
});

test('a Confluence page goes through the research pass (a secret is masked); no Confluence = said in words', async () => {
  const ok = await makeSourcePort({ jira: jira({}), confluence: page('- Refund within 14 days\n- Gift cards never expire') }).read('page', '123');
  assert.ok(ok.ok && /Refund within 14 days/.test(ok.text ?? '') && ok.label === 'Confluence: Returns policy');
  const secret = await makeSourcePort({ jira: jira({}), confluence: page('- Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789 to call it') }).read('page', '123');
  assert.ok(secret.ok && !/ghp_abcdefghijklmnopqrstuvwxyz0123456789/.test(secret.text ?? ''), 'the secret scan ran');
  const none = await makeSourcePort({ jira: jira({}) }).read('page', '123');
  assert.ok(!none.ok && /Confluence is not connected/.test(none.message));
  const broken = await makeSourcePort({ jira: jira({}), confluence: { view: async () => { throw new Error('404'); }, search: async () => [] } }).read('page', '999');
  assert.ok(!broken.ok && /could not be read/.test(broken.message));
  const text = await makeSourcePort({ jira: jira({}) }).read('text', '   ');
  assert.ok(!text.ok);
});
