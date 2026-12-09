// Stage H2 M2: the Ticket Viewer's classification, transition detection and the one approved write, with fakes. The sandbox
// scenarios h12 and h13 run the same code through the real CLI, the sidecar and the Jira stand-in.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BoardTicket, IssueDetail } from '../inbox/feedTypes.js';
import { fromConfirm, type Approved, type ViewerApprovals } from './approvals.js';
import { FIXTURE_NOW } from './fixtures.js';
import { FakeJira } from '../jira/fakeJira.js';
import { PortViewerJira, type JiraTransition, type ViewerJira } from './jira.js';
import { classify, TicketActions } from './ticketActions.js';
import { chooseTransition, MemoryTransitionMemory } from './transitions.js';

test('classification: unassigned, mine, in development, someone else, done', () => {
  const me = 'alice-dev';
  assert.equal(classify({ status: 'To Do', assignee: null }, me, undefined), 'unassigned');
  assert.equal(classify({ status: 'Backlog', assignee: me }, me, undefined), 'mine-todo');
  assert.equal(classify({ status: 'In Progress', assignee: 'Alice-Dev' }, me, undefined), 'mine-in-progress');
  assert.equal(classify({ status: 'In Progress', assignee: me }, me, { branch: 'feature/x' }), 'in-development');
  assert.equal(classify({ status: 'In Progress', assignee: 'bob-dev' }, me, undefined), 'other');
  assert.equal(classify({ status: 'To Do', assignee: 'bob-dev' }, me, undefined), 'other');
  assert.equal(classify({ status: 'Done', assignee: null }, me, undefined), 'done');
  assert.equal(classify({ status: 'To Do', assignee: null }, undefined, undefined), 'unassigned', 'not knowing who I am never makes it mine');
});

test('transitions: the configured names win, then what you chose before; a Jira list order is never a guess', () => {
  const offered: JiraTransition[] = [{ id: '1', name: 'Parked' }, { id: '2', name: 'in progress' }];
  assert.deepEqual(chooseTransition('start', offered, {}, undefined), { kind: 'matched', transition: { id: '2', name: 'in progress' }, via: 'setting' }, 'the default names match ignoring case');
  const odd: JiraTransition[] = [{ id: '1', name: 'Parked' }, { id: '7', name: 'Begin Work' }];
  const unknown = chooseTransition('start', odd, {}, undefined);
  assert.equal(unknown.kind, 'unknown', 'the first of Jira\'s list is not taken');
  assert.deepEqual(chooseTransition('start', odd, { start: ['Begin Work'] }, undefined), { kind: 'matched', transition: { id: '7', name: 'Begin Work' }, via: 'setting' });
  assert.deepEqual(chooseTransition('start', odd, {}, 'Begin Work'), { kind: 'matched', transition: { id: '7', name: 'Begin Work' }, via: 'remembered' });
  assert.equal(chooseTransition('start', odd, {}, 'Gone').kind, 'unknown', 'a remembered name that Jira no longer offers asks again');
});

interface Harness {
  tickets: TicketActions;
  writes: string[];
  asked: string[];
  chose: string[];
  traces: string[];
  breakage: string[];
  memory: MemoryTransitionMemory;
  state: { assignee: string | null; status: string };
}

function harness(opts: { approve?: boolean; offered?: JiraTransition[]; configured?: Record<string, string[]>; choice?: string; assignee?: string | null; status?: string; me?: string } = {}): Harness {
  const writes: string[] = [];
  const asked: string[] = [];
  const chose: string[] = [];
  const traces: string[] = [];
  const breakage: string[] = [];
  const memory = new MemoryTransitionMemory();
  const state = { assignee: opts.assignee === undefined ? null : opts.assignee, status: opts.status ?? 'To Do' };
  const offered = opts.offered ?? [{ id: '21', name: 'In Progress' }];
  const jira: ViewerJira = {
    transitions: async () => offered,
    assign: async (_a: Approved, key, user) => void writes.push(`assign ${key} ${user}`),
    transition: async (_a: Approved, key, t) => void writes.push(`transition ${key} ${t.id}`),
    create: async () => undefined,
  };
  const board = {
    load: async () => ({ tickets: [] as BoardTicket[], me: opts.me ?? 'alice-dev' }),
    issue: async (key: string): Promise<IssueDetail> => ({ key, summary: 'Add request logging', status: state.status, assignee: state.assignee, description: '' }),
  };
  const base = fromConfirm({ confirm: async (t) => (asked.push(t), opts.approve ?? true) });
  const approvals: ViewerApprovals = base;
  const tickets = new TicketActions({
    board,
    jira,
    approvals,
    transitions: () => opts.configured ?? {},
    memory,
    chooseTransition: async (_k, _s, available) => {
      chose.push(available.map((t) => t.name).join('|'));
      return opts.choice;
    },
    trace: (l) => traces.push(l),
    breakage: async (a, s) => (breakage.push(`${a}/${s}`), 'report.md'),
    now: () => FIXTURE_NOW,
  });
  return { tickets, writes, asked, chose, traces, breakage, memory, state };
}

test('Assign to me & start: ONE approval for the assignment and the transition, in that order', async () => {
  const h = harness();
  const card = await h.tickets.open('ABC-103');
  assert.equal(card.kind, 'unassigned');
  assert.deepEqual(card.actions.map((a) => a.id), ['assign-start'], 'one button');
  assert.deepEqual(h.writes, [], 'opening a card writes nothing');
  const out = await h.tickets.assignAndStart('ABC-103');
  assert.deepEqual(out, { status: 'started', transition: 'In Progress', assigned: true });
  assert.equal(h.asked.length, 1, 'one question');
  assert.match(h.asked[0]!, /Assign ABC-103 to alice-dev and move it to In Progress/);
  assert.deepEqual(h.writes, ['assign ABC-103 alice-dev', 'transition ABC-103 21']);
  assert.deepEqual(h.tickets.milestonesOf('ABC-103', 'assign-start')?.map((m) => m.state), ['done', 'done', 'done', 'done']);
  assert.match(h.traces.join('\n'), /jira-assign-start ABC-103: assigned to alice-dev, transitioned via 'In Progress'/);
});

test('declined: nothing is written, the milestones say so', async () => {
  const h = harness({ approve: false });
  const out = await h.tickets.assignAndStart('ABC-103');
  assert.equal(out.status, 'declined');
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.tickets.milestonesOf('ABC-103', 'assign-start')?.map((m) => m.state), ['done', 'skipped', 'skipped', 'skipped']);
});

test('a ticket that is mine but not started needs only the transition; someone else\'s, in progress or done is refused without asking', async () => {
  const mine = harness({ assignee: 'alice-dev', status: 'To Do' });
  const out = await mine.tickets.assignAndStart('ABC-110');
  assert.equal(out.status, 'started');
  assert.deepEqual(mine.writes, ['transition ABC-110 21'], 'no assignment when it is already yours');
  for (const [assignee, status, expected] of [['bob-dev', 'To Do', 'refused'], ['alice-dev', 'In Progress', 'nothing_to_do'], [null, 'Done', 'refused']] as const) {
    const h = harness({ assignee, status });
    assert.equal((await h.tickets.assignAndStart('ABC-9')).status, expected);
    assert.deepEqual(h.writes, []);
    assert.deepEqual(h.asked, []);
  }
});

test('an unknown transition asks ONCE, remembers the answer, and writes nothing until it knows', async () => {
  const offered = [{ id: '5', name: 'Parked' }, { id: '7', name: 'Begin Work' }];
  const h = harness({ offered, choice: 'Begin Work' });
  const out = await h.tickets.assignAndStart('ABC-103');
  assert.equal(out.status, 'started');
  assert.deepEqual(h.chose, ['Parked|Begin Work'], 'asked once');
  assert.deepEqual(h.writes, ['assign ABC-103 alice-dev', 'transition ABC-103 7']);
  assert.equal(h.memory.recall('ABC', 'start'), 'Begin Work');
  h.state.assignee = null;
  h.state.status = 'To Do';
  assert.equal((await h.tickets.assignAndStart('ABC-104')).status, 'started');
  assert.equal(h.chose.length, 1, 'the second ticket of the project is not asked again');

  const none = harness({ offered });
  const refused = await none.tickets.assignAndStart('ABC-103');
  assert.equal(refused.status, 'no_transition');
  assert.deepEqual(none.writes, [], 'no answer, no write');
  assert.deepEqual(none.asked, [], 'and no approval was asked for a write that cannot happen');
  assert.deepEqual(none.breakage, ['transition-unknown/transition']);
});

test('a failed write is traced and reported as a breakage', async () => {
  const h = harness();
  const failing = new TicketActions({
    board: { load: async () => ({ tickets: [], me: 'alice-dev' }), issue: async (key) => ({ key, summary: 's', status: 'To Do', assignee: null, description: '' }) },
    jira: { transitions: async () => [{ id: '21', name: 'In Progress' }], assign: async () => undefined, transition: async () => Promise.reject(new Error('HTTP 400')), create: async () => undefined },
    approvals: fromConfirm({ confirm: async () => true }),
    transitions: () => ({}),
    memory: new MemoryTransitionMemory(),
    chooseTransition: async () => undefined,
    trace: (l) => h.traces.push(l),
    breakage: async (a, s) => (h.breakage.push(`${a}/${s}`), 'r.md'),
  });
  const out = await failing.assignAndStart('ABC-103');
  assert.equal(out.status, 'error');
  assert.deepEqual(h.breakage, ['jira-assign-start/transition']);
  assert.match(h.traces.join('\n'), /transition failed - HTTP 400/);
});

test('the Jira writer: only the matching approval kind can write, and every write names its run (the client puts the marker on the transition)', async () => {
  const fake = new FakeJira({ transitions: { default: [{ id: '21', name: 'In Progress' }] } });
  const jira = new PortViewerJira(fake);
  assert.deepEqual(await jira.transitions('ABC-1'), [{ id: '21', name: 'In Progress' }]);
  const approved = await fromConfirm({ confirm: async () => true }).request({ kind: 'jira-assign-start', title: 't', detail: 'd', approveLabel: 'go' });
  const wrong = await fromConfirm({ confirm: async () => true }).request({ kind: 'review-post', title: 't', detail: 'd', approveLabel: 'go' });
  await assert.rejects(jira.assign(wrong!, 'ABC-1', 'me', 'run-1'), /cannot make this Jira write/);
  await jira.assign(approved!, 'ABC-1', 'alice-dev', 'run-1');
  await jira.transition(approved!, 'ABC-1', { id: '21', name: 'In Progress' }, 'run-1');
  assert.deepEqual(fake.calls.map((c) => c.op), ['transitions', 'assign', 'transition']);
  assert.deepEqual([fake.calls[1]!.args.user, fake.calls[1]!.args.runId], ['alice-dev', 'run-1']);
  assert.deepEqual([fake.calls[2]!.args.to, fake.calls[2]!.args.runId], [{ id: '21' }, 'run-1']);
});
