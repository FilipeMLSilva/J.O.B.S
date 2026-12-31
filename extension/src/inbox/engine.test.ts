// C1 (the design notes): fetch on open and daily, with a fake gh, fake MCP
// and a fake clock. The real-sidecar grouping check is inboxIntegration.test.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FixedRepoResolver } from '../live/fakePorts.js';
import { DAY_MS, InboxEngine, type InboxDegradedGate, type InboxFilters } from './engine.js';
import { FakeClock, FakePrs, FakeTickets, FakeTimers, MemoryState, ScriptedSidecar } from './fakePorts.js';
import type { InboxResult, InboxSnapshot, PrDto, TicketRow } from './types.js';

const RESULT: InboxResult = {
  groups: [],
  counts: { prs_in: 0, prs_grouped: 0, prs_keyed: 0, prs_unlinked: 0, tickets: 0 },
  mode: 'dev',
  prsHidden: null,
};

const PR: PrDto = { number: 1, title: '[ABC-1] x', url: 'https://example.invalid/pull/1', repo: 'example-org/example-repo' };
const TICKET: TicketRow = { key: 'ABC-1', summary: 'x', kind: 'assigned' };

function sidecar(overrides: Record<string, unknown> = {}): ScriptedSidecar {
  return new ScriptedSidecar({
    'mode/get': { mode: 'dev', pendingCount: 0, tasksRunning: 0 },
    'control/status': { stopped: false, runningCount: 0 },
    'adhoc/unfinished': { unfinished: [{ key: 'TASK-0000', branch: 'jobs/task-0000-x', prUrl: null, repo: 'example-org/example-repo' }] },
    'inbox/group': RESULT,
    ...overrides,
  });
}

function build(opts: {
  sc?: ScriptedSidecar;
  prs?: FakePrs;
  tickets?: FakeTickets;
  degraded?: InboxDegradedGate;
  onChange?: (s: InboxSnapshot) => void;
  filters?: () => InboxFilters;
}) {
  const clock = new FakeClock();
  const timers = new FakeTimers();
  const state = new MemoryState();
  const sc = opts.sc ?? sidecar();
  const prs = opts.prs ?? new FakePrs([PR]);
  const tickets = opts.tickets ?? new FakeTickets(true, { assigned: [TICKET], created: [] });
  const engine = new InboxEngine({
    sidecar: sc,
    degraded: () => opts.degraded,
    storagePath: '/tmp/jobs-test',
    repos: new FixedRepoResolver(),
    prs,
    tickets,
    clock,
    timers,
    state,
    onChange: opts.onChange,
    filters: opts.filters,
  });
  return { engine, clock, timers, state, sc, prs, tickets };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('the cockpit filters apply before the sidecar groups: ignored PRs and tickets, hidden types and labels are left out', async () => {
  const bot: PrDto = { ...PR, number: 2, author: 'dependabot[bot]' };
  const epic: TicketRow = { key: 'ABC-2', summary: 'e', issuetype: 'Epic', kind: 'new' };
  const draft: TicketRow = { key: 'ABC-3', summary: 'd', labels: ['PO-Draft'], kind: 'new' };
  const chore: TicketRow = { key: 'ABC-4', summary: 'chore: bump', kind: 'new' };
  const { engine, sc } = build({
    prs: new FakePrs([PR, bot]),
    tickets: new FakeTickets(true, { assigned: [TICKET], created: [epic, draft, chore] }),
    filters: () => ({ prs: ['author:dependabot[bot]'], tickets: ['title:/^chore/'], hiddenTypes: ['epic'], hiddenLabels: ['po-draft'] }),
  });
  await engine.refresh({ interactive: true });
  const group = sc.calls.find((c) => c.method === 'inbox/group')?.params as { prs: PrDto[]; tickets: TicketRow[] };
  assert.deepEqual(group.prs, [PR]);
  assert.deepEqual(group.tickets, [TICKET]);
});

test('opening fetches PRs, unfinished ad-hoc runs and tickets, then groups them in the sidecar', async () => {
  const { engine, sc, prs, tickets, state, clock } = build({});
  const snap = await engine.refresh({ interactive: true });
  assert.deepEqual(prs.asked, ['example-org/example-repo']);
  assert.equal(tickets.assignedCalls, 1);
  assert.equal(tickets.createdCalls, 1);
  const group = sc.calls.find((c) => c.method === 'inbox/group')?.params as { prs: PrDto[]; tickets: TicketRow[]; unfinished: unknown[] };
  assert.deepEqual(group.prs, [PR]);
  assert.deepEqual(group.tickets, [TICKET]);
  assert.equal(group.unfinished.length, 1, 'adhoc/unfinished runs are passed to the inbox so they show flagged');
  assert.equal(snap.result, RESULT);
  assert.deepEqual(snap.errors, {});
  assert.equal(state.value, clock.now());
});

test('start() fetches on open and arms exactly one daily timer; firing it fetches again and re-arms', async () => {
  const { engine, timers, prs } = build({});
  engine.start();
  await settle();
  await settle();
  assert.equal(prs.asked.length, 1, 'fetched on open');
  assert.equal(timers.armed.size, 1);
  assert.equal([...timers.armed.values()][0].ms, DAY_MS);

  timers.fire();
  await settle();
  await settle();
  assert.equal(prs.asked.length, 2, 'fetched again after a day');
  assert.equal(timers.armed.size, 1, 're-armed');
});

test('dispose() leaves no timer behind: a closed window runs nothing', async () => {
  const { engine, timers, prs } = build({});
  engine.start();
  await settle();
  await settle();
  assert.equal(timers.armed.size, 1);
  engine.dispose();
  assert.equal(timers.armed.size, 0);
  timers.fire();
  await settle();
  assert.equal(prs.asked.length, 1, 'nothing fetched after dispose');
});

test('disposing while the open fetch is in flight does not re-arm', async () => {
  const { engine, timers } = build({});
  engine.start();
  engine.dispose();
  await settle();
  await settle();
  assert.equal(timers.armed.size, 0);
});

test('an automatic fetch never connects the tracker; it says so instead of showing no tickets', async () => {
  const tickets = new FakeTickets(false, { assigned: [TICKET], created: [] });
  const { engine } = build({ tickets });
  const snap = await engine.refresh({ interactive: false });
  assert.equal(tickets.assignedCalls, 0);
  assert.match(snap.errors.tickets ?? '', /not connected/);
  const interactive = await engine.refresh({ interactive: true });
  assert.equal(tickets.assignedCalls, 1);
  assert.equal(interactive.errors.tickets, undefined);
});

test('a failed PR fetch is reported as failed and the tickets still show', async () => {
  const { engine, sc } = build({ prs: new FakePrs(new Error('gh: not logged in')) });
  const snap = await engine.refresh({ interactive: true });
  assert.match(snap.errors.prs ?? '', /not logged in/);
  assert.equal(snap.errors.tickets, undefined);
  const group = sc.calls.find((c) => c.method === 'inbox/group')?.params as { prs: unknown[]; tickets: unknown[] };
  assert.deepEqual(group.prs, []);
  assert.equal(group.tickets.length, 1);
});

test('a failed tracker is reported as failed and the PRs still show', async () => {
  const { engine } = build({ tickets: new FakeTickets(true, new Error('MCP server exited')) });
  const snap = await engine.refresh({ interactive: true });
  assert.match(snap.errors.tickets ?? '', /MCP server exited/);
  assert.equal(snap.errors.prs, undefined);
});

test('PO mode never touches gh or the ad-hoc ledger', async () => {
  const sc = sidecar({ 'mode/get': { mode: 'po', pendingCount: 0, tasksRunning: 0 } });
  const { engine, prs } = build({ sc });
  await engine.refresh({ interactive: true });
  assert.equal(prs.asked.length, 0);
  assert.ok(!sc.methods().includes('adhoc/unfinished'));
});

test('a stopped J.O.B.S or a degraded sidecar refuses the fetch before anything is asked', async () => {
  const stopped = sidecar({ 'control/status': { stopped: true, runningCount: 0 } });
  const a = build({ sc: stopped });
  const snapA = await a.engine.refresh({ interactive: true });
  assert.match(snapA.refused ?? '', /stopped/);
  assert.equal(a.prs.asked.length, 0);

  const b = build({ degraded: { refusalFor: () => 'The sidecar is not answering.' } });
  const snapB = await b.engine.refresh({ interactive: true });
  assert.equal(snapB.refused, 'The sidecar is not answering.');
  assert.equal(b.prs.asked.length, 0);
});

test('concurrent refreshes share one fetch', async () => {
  const { engine, prs } = build({});
  await Promise.all([engine.refresh({ interactive: true }), engine.refresh({ interactive: true })]);
  assert.equal(prs.asked.length, 1);
});

test('onChange fires with each snapshot', async () => {
  const seen: InboxSnapshot[] = [];
  const { engine } = build({ onChange: (s) => seen.push(s) });
  await engine.refresh({ interactive: true });
  assert.equal(seen.length, 1);
  assert.equal(engine.snapshot, seen[0]);
});
