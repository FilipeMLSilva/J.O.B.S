//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historiesOf, letGo, planLines, priorState, readyTransition, revert, type LetGoPorts } from './letGo.js';

const h = (created: string, ...items: Record<string, string | null>[]) => ({ created, items });
const raw = (...histories: ReturnType<typeof h>[]) => ({ key: 'ABC-1', changelog: { histories } });

const FROM_BACKLOG = raw(
  h('2026-10-01T09:00:00.000+0000', { field: 'status', from: '1', fromString: 'Open', to: '10000', toString: 'To Do' }),
  h('2026-10-28T14:30:00.000+0000', { field: 'assignee', from: null, fromString: null, to: 'me1', toString: 'Me One' }),
  h('2026-10-28T14:30:01.000+0000', { field: 'status', from: '10000', fromString: 'To Do', to: '3', toString: 'In Progress' }, { field: 'Sprint', from: '', fromString: '', to: '812', toString: 'Sprint 42' }),
);

test('the history is read oldest first; what the ticket was before the person last took it: status, sprint (the backlog), nobody', () => {
  assert.equal(historiesOf(FROM_BACKLOG).length, 3);
  assert.deepEqual(historiesOf({}), []);
  const p = priorState(historiesOf(FROM_BACKLOG), 'ME1')!;
  assert.equal(p.status, 'To Do');
  assert.deepEqual(p.sprint, { backlog: true });
  assert.deepEqual(p.assignee, { name: null, display: null });
  assert.deepEqual(planLines('ABC-1', p), ['Status: back to To Do (not In Progress).', 'Board: out of the sprint, back to the backlog.', 'Assignee: you are unassigned; nobody has it.']);
});

test('taken over from a colleague, in a sprint already: back to them, its swimlane status; the sprint is left; only the LAST taking counts', () => {
  const p = priorState(
    historiesOf(
      raw(
        h('2026-10-02T09:00:00.000+0000', { field: 'assignee', from: null, fromString: null, to: 'me1', toString: 'Me One' }),
        h('2026-10-03T09:00:00.000+0000', { field: 'assignee', from: 'me1', fromString: 'Me One', to: 'bob', toString: 'Bob B' }),
        h('2026-10-04T09:00:00.000+0000', { field: 'status', from: '10000', fromString: 'To Do', to: '3', toString: 'In Progress' }),
        h('2026-10-28T09:00:00.000+0000', { field: 'assignee', from: 'bob', fromString: 'Bob B', to: 'me1', toString: 'Me One' }),
        h('2026-10-28T09:00:05.000+0000', { field: 'Sprint', from: '700, 812', fromString: 'Sprint 41, Sprint 42', to: '813', toString: 'Sprint 43' }),
      ),
    ),
    'me1',
  )!;
  assert.equal(p.status, undefined, 'it was In Progress already when taken: left as it is');
  assert.deepEqual(p.assignee, { name: 'bob', display: 'Bob B' });
  assert.deepEqual(p.sprint, { backlog: false, id: 812, name: 'Sprint 42' });
  assert.match(planLines('ABC-1', p).join(' '), /Status: back to Ready \(not In Progress\)\..*Board: back to Sprint 42\..*Assignee: back to Bob B\./);
  assert.equal(priorState(historiesOf(FROM_BACKLOG), 'someone-else'), undefined, 'never assigned to the person: unknown');
  assert.match(planLines('ABC-1', undefined)[0]!, /you are unassigned and it is moved to Ready/);
});

function ports(o: { confirm?: boolean; transitions?: { id: string; name: string; to?: string }[]; failBacklog?: boolean; history?: unknown } = {}) {
  const calls: string[] = [];
  const asked: string[][] = [];
  const p: LetGoPorts = {
    history: async () => o.history ?? FROM_BACKLOG,
    me: async () => 'me1',
    transitions: async () => o.transitions ?? [{ id: '11', name: 'Stop progress', to: 'To Do' }, { id: '31', name: 'Done', to: 'Done' }],
    transition: async (k, id) => void calls.push(`transition ${k} ${id}`),
    assign: async (k, u) => void calls.push(`assign ${k} ${u}`),
    unassign: async (k) => void calls.push(`unassign ${k}`),
    moveToBacklog: async (k) => {
      if (o.failBacklog) throw new Error('HTTP 403');
      calls.push(`backlog ${k}`);
    },
    moveToSprint: async (id, k) => void calls.push(`sprint ${id} ${k}`),
    confirm: async (_t, lines) => (asked.push(lines), o.confirm ?? true),
    clearRecords: async () => (calls.push('records'), ['its run', 'its takeover record']),
    tidyGit: async () => (calls.push('git'), { removed: ['branch feature/ABC-1-x in app (no commits of its own)'], kept: [] }),
    now: () => 1,
  };
  return { p, calls, asked };
}

test('Revert & Let Go: asks once with the plan, then status, board, assignee, J.O.B.S records, git; says what it did', async () => {
  const r = ports();
  const out = await letGo('ABC-1', r.p);
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0]!.join('\n'), /back to To Do[\s\S]*back to the backlog[\s\S]*unassigned[\s\S]*J\.O\.B\.S: anything it still holds[\s\S]*Git: /);
  assert.deepEqual(r.calls, ['transition ABC-1 11', 'backlog ABC-1', 'unassign ABC-1', 'records', 'git']);
  assert.deepEqual(out.status === 'done' ? out.lines : [], ['ABC-1 is back in To Do.', 'ABC-1 is back in the backlog.', 'You are unassigned.', 'Cleared: its run, its takeover record.', 'Removed: branch feature/ABC-1-x in app (no commits of its own).']);
});

test('cancelled: nothing at all; a step that fails is said and the rest goes on; no way back says to move it by hand', async () => {
  const no = ports({ confirm: false });
  assert.deepEqual(await letGo('ABC-1', no.p), { status: 'cancelled' });
  assert.deepEqual(no.calls, []);
  const partial = ports({ failBacklog: true, transitions: [{ id: '31', name: 'Done', to: 'Done' }] });
  const out = await letGo('ABC-1', partial.p);
  const lines = out.status === 'done' ? out.lines.join(' ') : '';
  assert.match(lines, /Jira offers no way from its current status to Ready: move it by hand\./);
  assert.match(lines, /could not be put back in the backlog \(HTTP 403\): move it on the board by hand\./);
  assert.deepEqual(partial.calls, ['unassign ABC-1', 'records', 'git']);
  const unread = ports();
  unread.p.history = async () => {
    throw new Error('HTTP 500');
  };
  assert.match(await letGo('ABC-1', unread.p).then((o) => (o.status === 'error' ? o.message : '')), /could not read ABC-1's history, so nothing was changed/);
  assert.deepEqual(unread.calls, []);
});

test('Let Go lands in Ready, never In Progress: the waiting status it had before, else the first Ready-like one', () => {
  const opts = [{ id: '21', name: 'Start', to: 'In Progress' }, { id: '11', name: 'Stop progress', to: 'Selected for Development' }, { id: '41', name: 'Back', to: 'Ready' }, { id: '31', name: 'Done', to: 'Done' }];
  assert.deepEqual(readyTransition(opts, 'Selected for Development'), { id: '11', to: 'Selected for Development' }, 'its status before you took it');
  assert.deepEqual(readyTransition(opts, 'In Progress'), { id: '41', to: 'Ready' }, 'taken while In Progress already: Ready, not back to In Progress');
  assert.deepEqual(readyTransition(opts), { id: '41', to: 'Ready' });
  assert.equal(readyTransition([{ id: '21', name: 'Start', to: 'In Progress' }, { id: '31', name: 'Done', to: 'Done' }]), undefined);
});

test('Revert asks once with the exact list, wipes J.O.B.S\'s records and the local work, and never touches Jira', async () => {
  const calls: string[] = [];
  const asked: string[][] = [];
  const ports = (ok: boolean) => ({
    planGit: async () => ({
      discard: ['the worktree /w/ABC-1 with 3 uncommitted files and the branch feature/ABC-1-x in app with 2 local commits'],
      kept: ['feature/ABC-1-y in app (it is on origin: delete it there if it should go; while it exists, Start continues from it)'],
      apply: async () => (calls.push('git'), { removed: ['the worktree /w/ABC-1', 'the branch feature/ABC-1-x in app'], kept: [] }),
    }),
    confirm: async (_t: string, lines: string[]) => (asked.push(lines), ok),
    clearRecords: async () => (calls.push('records'), ['its run', 'its plan, research memory and setup']),
  });
  assert.deepEqual(await revert('ABC-1', ports(false)), { status: 'cancelled' });
  assert.deepEqual(calls, [], 'cancelled: nothing');
  const out = await revert('ABC-1', ports(true));
  assert.match(asked[1]!.join('\n'), /Jira: nothing changes\. ABC-1 stays assigned to you and In Progress[\s\S]*Discarded: the worktree \/w\/ABC-1 with 3 uncommitted files[\s\S]*Kept: feature\/ABC-1-y in app \(it is on origin/);
  assert.deepEqual(calls, ['records', 'git']);
  assert.match(out.status === 'done' ? out.lines.join(' ') : '', /Cleared: its run.*Discarded: the worktree \/w\/ABC-1, the branch feature\/ABC-1-x in app\..*still yours and In Progress/);
});

test('A ticket you never took is not touched in Jira; its local work is discarded whole and its chat archived', async () => {
  const r = ports({ history: [] });
  r.p.assignee = async () => null;
  r.p.discard = { lines: ['the worktree /wt/ABC-2096 and the branch feature/ABC-2096-waf in devops'], kept: ['feature/ABC-2096-waf in devops-web (it is on origin)'], apply: async () => (r.calls.push('discard'), { removed: ['the worktree /wt/ABC-2096'], kept: [] }) };
  r.p.archiveChat = async (k) => (r.calls.push(`archive ${k}`), `Dev - ${k}`);
  const out = await letGo('ABC-2096', r.p);
  assert.match(r.asked[0]![0]!, /^Jira: nothing changes: ABC-2096 is not assigned to you and you never took it/);
  assert.match(r.asked[0]!.join('\n'), /Git: discarded: the worktree \/wt\/ABC-2096[\s\S]*Git: kept: feature\/ABC-2096-waf in devops-web[\s\S]*Chat: its Dev chat is archived/);
  assert.deepEqual(r.calls, ['records', 'discard', 'archive ABC-2096'], 'no Jira write');
  assert.equal(out.status, 'done');
  assert.match(out.status === 'done' ? out.lines.join(' ') : '', /ABC-2096 is left as it is in Jira\.[\s\S]*Dev - ABC-2096 is archived\./);
  const mine = ports({ history: [] });
  mine.p.assignee = async () => 'me1';
  await letGo('ABC-2096', mine.p);
  assert.ok(mine.calls.includes('unassign ABC-2096'), 'assigned to you (even with no history of it): you are unassigned as before');
});
