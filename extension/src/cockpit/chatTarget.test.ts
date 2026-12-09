// Tech debt T10: which chat a queue item has (pure part extracted from panel.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue, promoteAndAssign, type PrInput, type RunInput, type TicketInput } from '../queue/states.js';
import { WorkLedger, MemoryLedgerStore } from './ledger.js';
import { chatTargetOf } from './chatTarget.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const REPO = 'ghe.example.test/acme/widget-api';
const one = (d: { prs?: PrInput[]; tickets?: TicketInput[]; runs?: RunInput[] }) => buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, ...d }).items[0]!;
const pr: PrInput = { repo: REPO, number: 7, title: 'ABC-12 Add retries', author: 'bob-dev', draft: false, ci: 'passing', review: 'pending', merge: 'clean' };
const tk: TicketInput = { key: 'ABC-1', summary: 's', status: 'To Do', assignee: null };

test('T10 an ad-hoc item switches by its own chat title', () => {
  const item = one({ runs: [{ id: 'a', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #3' }] });
  assert.deepEqual(chatTargetOf(item, {}), { title: 'Ad-Hoc #3' });
});

test('T10 a promoted ad-hoc item (key plus chat) still gives its Ad-Hoc title, never a Dev chat', () => {
  const run = promoteAndAssign({ id: 'a', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #3' }, { key: 'ABC-5', assignee: 'alice-dev' });
  const item = one({ runs: [run] });
  assert.equal(item.kind, 'run');
  assert.deepEqual(chatTargetOf(item, { mode: 'dev' }), { title: 'Ad-Hoc #3' });
});

test('T10 the ledger path: startAdhoc(id, "Ad-Hoc #3") shows that name as the row title and chat, and the chat target', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  l.startAdhoc('adhoc-1', 'Ad-Hoc #3');
  const item = one({ runs: l.toRuns() });
  assert.equal(item.title, 'Ad-Hoc #3');
  assert.equal(item.chat, 'Ad-Hoc #3');
  assert.deepEqual(chatTargetOf(item, {}), { title: 'Ad-Hoc #3' });
});

test('T10 a PR gives the review role, with the ticket key named by its title or branch, else PR-n', () => {
  const item = one({ prs: [pr] });
  assert.deepEqual(chatTargetOf(item, { pr: { title: pr.title, headRef: 'feat/x' } }), { role: 'review', key: 'ABC-12', repo: REPO, number: 7 });
  assert.deepEqual(chatTargetOf(item, { pr: { title: 'no key', headRef: 'abc-99-branch' } })!.key, 'ABC-99');
  assert.equal(chatTargetOf(item, { pr: { title: 'no key', headRef: 'main' } })!.key, 'PR-7');
  assert.equal(chatTargetOf(item, {})!.key, 'PR-7');
});

test('My own PR gives the dev role (its comments are addressed in the Dev chat), never a review chat', () => {
  const item = one({ prs: [pr] });
  assert.deepEqual(chatTargetOf(item, { pr: { title: pr.title, headRef: 'feat/x', mine: true } }), { role: 'dev', key: 'ABC-12', repo: REPO, number: 7 });
});

test('T10 an agent dispatched on a PR also gives the review role', () => {
  const item = one({ runs: [{ id: 'r', repo: REPO, title: 't', status: 'running', dispatch: { agent: 'review', number: 7 } }] });
  assert.equal(chatTargetOf(item, {})!.role, 'review');
  assert.equal(chatTargetOf(item, {})!.number, 7);
});

test('T10 a ticket gives the dev role, or po in PO mode; an item with no key and no chat gives nothing', () => {
  const item = one({ tickets: [tk] });
  assert.deepEqual(chatTargetOf(item, { mode: 'dev' }), { role: 'dev', key: 'ABC-1' });
  assert.deepEqual(chatTargetOf(item, {}), { role: 'dev', key: 'ABC-1' });
  assert.deepEqual(chatTargetOf(item, { mode: 'po' }), { role: 'po', key: 'ABC-1' });
  const bare = { ...item, ref: {}, chat: undefined };
  assert.equal(chatTargetOf(bare, {}), undefined);
});

test('T10 a ticket run WITHOUT a chat title gives the ticket chat', () => {
  const item = one({ runs: [{ key: 'ABC-2', title: 't', status: 'running' }] });
  assert.deepEqual(chatTargetOf(item, {}), { role: 'dev', key: 'ABC-2' });
});

test('A ticket\'s review opens its Review chat; the ticket itself keeps its Dev chat', () => {
  const item = one({ tickets: [tk] });
  assert.deepEqual(chatTargetOf(item, { mode: 'dev', review: true }), { role: 'review', key: 'ABC-1' });
  assert.deepEqual(chatTargetOf(item, { mode: 'dev' }), { role: 'dev', key: 'ABC-1' });
});
