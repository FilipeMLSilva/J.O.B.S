//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelAsk } from '../viewers/modelAsk.js';
import type { TicketFinder, TicketHit } from '../viewers/ticketFinder.js';
import type { TicketDraft } from '../viewers/handoff.js';
import { MAX_SUGGESTIONS, PromotionTickets } from './tickets.js';

const WORK = { repo: 'acme/app', branch: 'feature/ABC-0000-debug-menu', base: 'main', title: 'Debug menu with scenarios' };
const hit = (key: string, title: string, status = 'To Do', description = ''): TicketHit => ({ key, title, status, description }) as TicketHit;

function rig(o: { lookup?: Record<string, TicketHit>; search?: TicketHit[]; draft?: string; askFails?: boolean; created?: { status: 'created'; key: string } | { status: string; message: string }; projectKey?: string; subjects?: string[] } = {}) {
  const jql: string[] = [];
  const created: { project: string; draft: TicketDraft; byPerson?: boolean }[] = [];
  const finder: TicketFinder = {
    lookup: async (key) => o.lookup?.[key],
    search: async (q) => (jql.push(q), o.search ?? []),
  };
  const ask: ModelAsk = {
    ask: async () => (o.askFails ? { ok: false, status: 'error', message: 'model down' } : { ok: true, text: o.draft ?? JSON.stringify({ title: 'Model title', story: 'As a tester, I want a debug menu.', acceptance_criteria: ['scenarios are listed'] }) }),
  } as ModelAsk;
  const port = new PromotionTickets({
    finder,
    ask,
    handoff: { createTicket: async (project, draft, opts) => (created.push({ project, draft, ...(opts?.byPerson ? { byPerson: true } : {}) }), o.created ?? { status: 'created', key: 'ABC-101' }) },
    projectKey: () => o.projectKey,
    facts: async () => ({ subjects: o.subjects ?? ['ABC-0000 debug menu scenarios', 'scenario catalog'], files: ['src/debug/DebugMenuScreen.tsx', 'src/debug/scenarioCatalog.ts'] }),
  });
  return { port, jql, created };
}

test('suggest: a key named in the branch or a commit that Jira knows comes first; a done one or an unknown one is left out', async () => {
  const r = rig({ lookup: { 'ABC-0000': hit('ABC-0000', 'Debug menu', 'In Progress') }, projectKey: 'ABC' });
  assert.deepEqual(await r.port.suggest(WORK), [{ key: 'ABC-0000', title: 'Debug menu', status: 'In Progress', reason: 'the branch name feature/ABC-0000-debug-menu names it' }]);
  assert.deepEqual(r.jql, [], 'no search when the work names its ticket');
  const done = rig({ lookup: { 'ABC-0000': hit('ABC-0000', 'Old', 'Done') }, projectKey: 'ABC' });
  await done.port.suggest(WORK);
  assert.equal(done.jql.length, 1, 'a done ticket is no suggestion: the text search runs');
});

test('suggest: otherwise the project\'s open tickets by keywords of the title, commits and files, best first, capped', async () => {
  const many = Array.from({ length: 14 }, (_, n) => hit(`ABC-${n + 1}`, n === 3 ? 'Debug menu scenarios' : `scenario ${n}`));
  const r = rig({ search: many, projectKey: 'ABC' });
  const list = await r.port.suggest(WORK);
  assert.match(r.jql[0]!, /^project = ABC AND statusCategory != Done AND \(text ~ "/);
  assert.match(r.jql[0]!, /"debug"|"scenario"|"menu"/);
  assert.equal(list[0]!.key, 'ABC-4', 'the ticket whose title holds most keywords first');
  assert.ok(list.length <= MAX_SUGGESTIONS);
  assert.equal(await rig({ search: many }).port.suggest(WORK).then((l) => l.length), 0, 'no project key: no search');
});

test('create: drafts from the work, the summary is the person\'s title, created as the person (byPerson) in the configured project', async () => {
  const r = rig({ projectKey: 'ABC' });
  assert.deepEqual(await r.port.create(WORK), { key: 'ABC-101', title: 'Debug menu with scenarios' });
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0]!.project, 'ABC');
  assert.equal(r.created[0]!.byPerson, true);
  assert.deepEqual(r.created[0]!.draft, { title: 'Debug menu with scenarios', story: 'As a tester, I want a debug menu.', criteria: ['scenarios are listed'], repo: 'acme/app' });
});

test('create: no project key falls back to the key in the branch; none at all, an undraftable answer or a refused write create nothing, with why', async () => {
  const fallback = rig();
  await fallback.port.create(WORK);
  assert.equal(fallback.created[0]!.project, 'ABC');
  const none = rig({ subjects: ['debug menu scenarios'] });
  const out = await none.port.create({ ...WORK, branch: 'debug-menu' });
  assert.match('error' in out ? out.error : '', /Set jobs\.jira\.projectKey/);
  assert.equal(none.created.length, 0);
  const bad = rig({ projectKey: 'ABC', draft: 'not json' });
  assert.match(await bad.port.create(WORK).then((o) => ('error' in o ? o.error : '')), /could not be drafted/);
  assert.equal(bad.created.length, 0);
  const down = rig({ projectKey: 'ABC', askFails: true });
  assert.match(await down.port.create(WORK).then((o) => ('error' in o ? o.error : '')), /model down/);
  const refused = rig({ projectKey: 'ABC', created: { status: 'refused', message: 'The switch to PO mode was refused' } });
  assert.deepEqual(await refused.port.create(WORK), { error: 'The switch to PO mode was refused' });
});

test('create: the person\'s messages and the diff reach the draft, and the ticket says why, what, the edge cases and where the work is', async () => {
  const blocks: string[] = [];
  const created: TicketDraft[] = [];
  const port = new PromotionTickets({
    finder: { lookup: async () => undefined, search: async () => [] },
    ask: { ask: async (_id: string, v: Record<string, string>) => (blocks.push(v.WORK_BLOCK!), { ok: true, text: JSON.stringify({ title: 'm', story: 'As a tester, I want a debug menu, so that I need no real booking.', why: 'Testers book real cars to test.', what: ['A debug menu'], edge_cases: ['No location permission: to decide'], acceptance_criteria: ['The menu opens'] }) }) } as unknown as ModelAsk,
    handoff: { createTicket: async (_p, draft) => (created.push(draft), { status: 'created', key: 'ABC-101', criteria: { in: 'field', field: 'Acceptance Criteria' } }) },
    projectKey: () => 'ABC',
    facts: async () => ({ subjects: ['debug menu'], files: ['src/debug/Menu.tsx'], diff: '+menu', intent: ['Testers should not need real bookings'] }),
  });
  const out = await port.create({ ...WORK, adhocId: 'chat-1' });
  assert.deepEqual(out, { key: 'ABC-101', title: 'Debug menu with scenarios', criteria: { in: 'field', field: 'Acceptance Criteria' } });
  assert.match(blocks[0]!, />>> Testers should not need real bookings/);
  assert.match(blocks[0]!, /Diff \(whole\):\n\+menu/);
  assert.match(blocks[0]!, /Title the person gave the work: Debug menu with scenarios/);
  assert.equal(created[0]!.why, 'Testers book real cars to test.');
  assert.deepEqual(created[0]!.edgeCases, ['No location permission: to decide']);
  assert.equal(created[0]!.repo, 'acme/app');
});
