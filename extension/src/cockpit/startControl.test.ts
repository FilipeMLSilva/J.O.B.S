// Item 1: the ONE Assign -> Start button, with fakes. Pure of the editor.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialPhase, jiraTurns, StartControl, startViewOf, type StartPhase, type StartPorts } from './startControl.js';

interface Rig {
  ctl: StartControl;
  calls: string[];
  toasts: { text: string; undo?: { label: string; run: () => void } }[];
  changed: string[];
  gate: { release: () => void };
}

function rig(over: { me?: string | undefined; lifeStatus?: string; lifeMessage?: string; assignFails?: boolean; hold?: boolean; status?: string; transitions?: { id: string; name: string; to?: string }[]; startDevFails?: boolean; unassignFails?: boolean } = {}): Rig {
  const calls: string[] = [];
  const toasts: Rig['toasts'] = [];
  const changed: string[] = [];
  let release = (): void => {};
  const held = new Promise<void>((r) => (release = r));
  const ports: StartPorts = {
    jira: {
      async assign(key, user) {
        calls.push(`assign ${key} ${user}`);
        if (over.hold) await held;
        if (over.assignFails) throw new Error('Jira said 500');
      },
      async unassign(key) {
        calls.push(`unassign ${key}`);
        if (over.unassignFails) throw new Error('nope');
      },
      async issueStatus() {
        return over.status ?? 'To Do';
      },
      async transitions() {
        return over.transitions ?? [];
      },
      async transition(key, to) {
        calls.push(`transition ${key} ${to.id}`);
        return {};
      },
    },
    life: {
      async start(key) {
        calls.push(`life.start ${key}`);
        return { status: over.lifeStatus ?? 'moved', ...(over.lifeMessage ? { message: over.lifeMessage } : {}) };
      },
    },
    async me() {
      return 'me' in over ? over.me : 'alice-dev';
    },
    async startDev(key) {
      calls.push(`startDev ${key}`);
      if (over.startDevFails) throw new Error('no agent');
    },
    toast: (text, undo) => toasts.push({ text, ...(undo ? { undo } : {}) }),
    trace: () => {},
    changed: (k) => changed.push(k),
    now: () => 1000,
  };
  return { ctl: new StartControl(ports), calls, toasts, changed, gate: { release } };
}

test('initialPhase table: none for done and for others, assign for unassigned, start for mine, started while a dev run is live', () => {
  const t = (assignee: string | null, status = 'To Do') => ({ assignee, status });
  assert.equal(initialPhase(t(null), 'alice-dev', false), 'assign');
  assert.equal(initialPhase(t(''), 'alice-dev', false), 'assign');
  assert.equal(initialPhase(t('Alice-Dev'), 'alice-dev', false), 'start', 'case-insensitive');
  assert.equal(initialPhase(t('alice-dev'), 'alice-dev', true), 'started');
  assert.equal(initialPhase(t('bob'), 'alice-dev', false), 'takeover', '2026-10-22: someone else\'s ticket is taken over');
  assert.equal(initialPhase(t('alice-dev'), 'alice-dev', false, true), 'continue', 'taken over, not continued yet');
  assert.equal(initialPhase(t('alice-dev'), undefined, false), 'none', 'no user known: nothing is mine');
  for (const s of ['Done', 'Closed', 'Resolved', ' Complete ', "Won't Do", 'Cancelled', 'canceled']) assert.equal(initialPhase(t(null, s), 'alice-dev', false), 'none', s);
});

test('startViewOf: label, disabled and the 2-segment mark per phase', () => {
  assert.deepEqual(startViewOf('assign'), { phase: 'assign', label: 'Assign to me', disabled: false, steps: 0 });
  assert.deepEqual(startViewOf('assigning'), { phase: 'assigning', label: 'Assigning…', disabled: true, steps: 0 });
  assert.deepEqual(startViewOf('start'), { phase: 'start', label: 'Start', disabled: false, steps: 1 });
  assert.deepEqual(startViewOf('starting'), { phase: 'starting', label: 'Starting…', disabled: true, steps: 1 });
  assert.deepEqual(startViewOf('started'), { phase: 'started', label: 'Started', disabled: true, steps: 2 });
  assert.equal(startViewOf('none').disabled, true);
  assert.equal(startViewOf('start', 'a note').note, 'a note');
});

test('click 1 sets "assigning" before any await: a second click is ignored and Jira sees ONE assign', async () => {
  const r = rig({ hold: true });
  const first = r.ctl.click('ABC-1', 'assign');
  assert.equal(r.ctl.isBusy('ABC-1'), true, 'busy synchronously, before Jira answered');
  assert.equal(r.ctl.view('ABC-1', { assignee: null, status: 'To Do' }, 'alice-dev', false).label, 'Assigning…');
  const second = await r.ctl.click('ABC-1', 'assign');
  assert.equal(second.status, 'ignored');
  r.gate.release();
  assert.equal((await first).status, 'assigned');
  assert.equal(r.calls.filter((c) => c.startsWith('assign ')).length, 1);
});

test('assign then life.start exactly once, in that order; the button becomes Start; the toast has Undo', async () => {
  const r = rig();
  const out = await r.ctl.click('ABC-1', 'assign');
  assert.equal(out.status, 'assigned');
  assert.deepEqual(r.calls, ['assign ABC-1 alice-dev', 'life.start ABC-1']);
  assert.equal(r.ctl.view('ABC-1', { assignee: null, status: 'To Do' }, 'alice-dev', false).phase, 'start', 'wins over a board that has not refreshed');
  assert.equal(r.toasts.length, 1);
  assert.equal(r.toasts[0]!.undo?.label, 'Undo');
  assert.match(r.toasts[0]!.text, /ABC-1 is yours and in progress/);
});

test('when the lifecycle did not move the status the toast says why and the note shows', async () => {
  const r = rig({ lifeStatus: 'unknown', lifeMessage: 'No In Progress transition.' });
  await r.ctl.click('ABC-1', 'assign');
  assert.match(r.toasts[0]!.text, /No In Progress transition/);
  assert.equal(r.ctl.view('ABC-1', { assignee: null, status: 'To Do' }, 'alice-dev', false).note, 'No In Progress transition.');
});

test('a late "assign" click after the button became Start is ignored (no second assign)', async () => {
  const r = rig();
  await r.ctl.click('ABC-1', 'assign');
  const late = await r.ctl.click('ABC-1', 'assign');
  assert.equal(late.status, 'ignored');
  assert.match((late as { reason: string }).reason, /moved on/);
  assert.equal(r.calls.filter((c) => c.startsWith('assign ')).length, 1);
});

test('Undo unassigns and moves back by the transition target (or name); says so when Jira offers no way back', async () => {
  const back = rig({ transitions: [{ id: '11', name: 'Reopen', to: 'to do' }] });
  await back.ctl.click('ABC-1', 'assign');
  back.toasts[0]!.undo!.run();
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(back.calls.slice(2), ['transition ABC-1 11', 'unassign ABC-1']);
  assert.match(back.toasts.at(-1)!.text, /unassigned again/);
  assert.equal(back.ctl.view('ABC-1', { assignee: 'alice-dev', status: 'In Progress' }, 'alice-dev', false).phase, 'assign');

  const byName = rig({ transitions: [{ id: '12', name: 'To Do' }] });
  await byName.ctl.click('ABC-1', 'assign');
  await byName.ctl.undo('ABC-1');
  assert.ok(byName.calls.includes('transition ABC-1 12'));

  const none = rig({ transitions: [{ id: '13', name: 'Done', to: 'Done' }] });
  await none.ctl.click('ABC-1', 'assign');
  await none.ctl.undo('ABC-1');
  assert.ok(!none.calls.some((c) => c.startsWith('transition ')));
  assert.ok(none.calls.includes('unassign ABC-1'));
  assert.match(none.toasts.at(-1)!.text, /Jira offers no way back to To Do/);
});

test('a failed Undo goes back to Start and says so; Undo with nothing recorded does nothing', async () => {
  const r = rig({ unassignFails: true });
  await r.ctl.undo('ZZZ-9');
  assert.deepEqual(r.calls, []);
  assert.equal(r.toasts.length, 0, 'no record: no toast either');
  await r.ctl.click('ABC-1', 'assign');
  await r.ctl.undo('ABC-1');
  assert.match(r.toasts.at(-1)!.text, /Could not undo ABC-1/);
  assert.equal(r.ctl.view('ABC-1', { assignee: null, status: 'To Do' }, 'alice-dev', false).phase, 'start');
});

test('no Jira user: an error, the button stays "assign" with the note, and NOTHING is written', async () => {
  const r = rig({ me: undefined });
  const out = await r.ctl.click('ABC-1', 'assign');
  assert.equal(out.status, 'error');
  assert.deepEqual(r.calls, []);
  const v = r.ctl.view('ABC-1', { assignee: null, status: 'To Do' }, undefined, false);
  assert.equal(v.phase, 'assign');
  assert.match(v.note ?? '', /Nothing was written/);
});

test('a failed assign returns to "assign" with a Failed note and no life.start', async () => {
  const r = rig({ assignFails: true });
  const out = await r.ctl.click('ABC-1', 'assign');
  assert.deepEqual(out, { status: 'error', message: 'Jira said 500' });
  assert.ok(!r.calls.includes('life.start ABC-1'));
  const v = r.ctl.view('ABC-1', { assignee: null, status: 'To Do' }, 'alice-dev', false);
  assert.equal(v.phase, 'assign');
  assert.match(v.note ?? '', /Failed: Jira said 500/);
});

test('the start step calls startDev once, ends "started", and a second click while started is ignored', async () => {
  const r = rig();
  const out = await r.ctl.click('ABC-1', 'start');
  assert.deepEqual(out, { status: 'started' });
  assert.deepEqual(r.calls, ['life.start ABC-1', 'startDev ABC-1'], 'idempotent move first, then the launch');
  assert.equal(r.ctl.view('ABC-1', { assignee: 'alice-dev', status: 'In Progress' }, 'alice-dev', false).phase, 'started');
  assert.equal((await r.ctl.click('ABC-1', 'start')).status, 'ignored');
  assert.equal(r.calls.filter((c) => c === 'startDev ABC-1').length, 1);
});

test('start: a lifecycle error stops before the agent; a startDev failure returns to Start with a note', async () => {
  const bad = rig({ lifeStatus: 'error', lifeMessage: 'move failed' });
  assert.deepEqual(await bad.ctl.click('ABC-1', 'start'), { status: 'error', message: 'move failed' });
  assert.ok(!bad.calls.includes('startDev ABC-1'));
  assert.equal(bad.ctl.view('ABC-1', { assignee: 'alice-dev', status: 'To Do' }, 'alice-dev', false).phase, 'start');

  const fail = rig({ startDevFails: true });
  const out = await fail.ctl.click('ABC-1', 'start');
  assert.equal(out.status, 'error');
  assert.match(fail.ctl.view('ABC-1', { assignee: 'alice-dev', status: 'To Do' }, 'alice-dev', false).note ?? '', /Failed: no agent/);
});

test('settle returns "Started" to the board\'s phase and tells the cockpit; settle on anything else changes nothing', async () => {
  const r = rig();
  await r.ctl.click('ABC-1', 'start');
  const before = r.changed.length;
  r.ctl.settle('ABC-1');
  assert.equal(r.changed.length, before + 1);
  assert.equal(r.ctl.view('ABC-1', { assignee: 'alice-dev', status: 'In Progress' }, 'alice-dev', false).phase, 'start');
  r.ctl.settle('ABC-1');
  assert.equal(r.changed.length, before + 1, 'nothing to settle');
});

test('a ticket assigned to me opens on Start; the board wins for done, others and live runs', () => {
  const r = rig();
  assert.equal(r.ctl.view('ABC-1', { assignee: 'alice-dev', status: 'To Do' }, 'alice-dev', false).phase, 'start');
  assert.equal(r.ctl.view('ABC-1', { assignee: 'alice-dev', status: 'To Do' }, 'alice-dev', true).phase, 'started');
  assert.equal(r.ctl.view('ABC-1', { assignee: 'bob', status: 'To Do' }, 'alice-dev', false).phase, 'takeover');
  const phases: StartPhase[] = ['none', 'assign', 'start'];
  assert.ok(phases.length);
});

import { MemoryTakeoverStore, Takeovers } from './takeover.js';

function takeoverRig(owner: string | null = 'bob-dev') {
  const calls: string[] = [];
  const toasts: { text: string; undo?: { label: string; run: () => void } }[] = [];
  const store = new Takeovers(new MemoryTakeoverStore(), () => 5);
  const ctl = new StartControl({
    jira: {
      assign: async (key, user) => void calls.push(`assign ${key} ${user}`),
      unassign: async (key) => void calls.push(`unassign ${key}`),
      issueStatus: async () => 'In Progress',
      transitions: async () => [{ id: '11', name: 'Back', to: 'In Progress' }],
      transition: async (key, to) => (calls.push(`transition ${key} ${to.id}`), {}),
      assigneeOf: async () => owner,
    },
    life: { start: async (key) => (calls.push(`life.start ${key}`), { status: 'already' }) },
    me: async () => 'alice-dev',
    startDev: async (key) => void calls.push(`startDev ${key}`),
    toast: (text, undo) => void toasts.push({ text, ...(undo ? { undo } : {}) }),
    trace: () => {},
    takeover: store,
    now: () => 1000,
  });
  return { ctl, calls, toasts, store };
}

test('Takeover -> Continue: the ticket becomes mine (the previous owner is remembered), then the dev agent starts and its run takes the branch over', async () => {
  const r = takeoverRig();
  const bob = { assignee: 'bob-dev', status: 'In Progress' };
  const v = r.ctl.view('ABC-1', bob, 'alice-dev', false);
  assert.deepEqual([v.phase, v.label, v.steps], ['takeover', 'Takeover', 0]);
  const out = await r.ctl.click('ABC-1', 'takeover');
  assert.deepEqual(out, { status: 'taken-over', from: 'bob-dev' });
  assert.deepEqual(r.calls, ['assign ABC-1 alice-dev', 'life.start ABC-1']);
  assert.deepEqual(r.store.pending('ABC-1'), { from: 'bob-dev', at: 5 });
  assert.match(r.toasts[0]!.text, /ABC-1 is yours now, taken over from bob-dev\. Continue checks out its branch and pulls it before Research\./);
  // The board now says it is mine; the takeover is still pending, so the button is Continue (also after a reload).
  const mine = { assignee: 'alice-dev', status: 'In Progress' };
  assert.deepEqual([r.ctl.view('ABC-1', mine, 'alice-dev', false).phase, r.ctl.view('ABC-1', mine, 'alice-dev', false).label], ['continue', 'Continue']);
  assert.equal(new StartControl({ takeover: r.store } as unknown as StartPorts).view('ABC-1', mine, 'alice-dev', false).phase, 'continue', 'a fresh control (a reload) reads the store');
  assert.deepEqual(await r.ctl.click('ABC-1', 'continue'), { status: 'started' });
  assert.equal(r.calls.at(-1), 'startDev ABC-1');
  assert.equal(r.ctl.view('ABC-1', mine, 'alice-dev', false).phase, 'started');
});

test('Undo of a Takeover gives the ticket back to its previous owner and forgets the takeover', async () => {
  const r = takeoverRig();
  await r.ctl.click('ABC-1', 'takeover');
  r.toasts[0]!.undo!.run();
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(r.calls.slice(2), ['transition ABC-1 11', 'assign ABC-1 bob-dev']);
  assert.ok(!r.calls.includes('unassign ABC-1'), 'given back, not unassigned');
  assert.equal(r.store.pending('ABC-1'), undefined);
  assert.match(r.toasts.at(-1)!.text, /ABC-1 is back with bob-dev/);
  assert.equal(r.ctl.view('ABC-1', { assignee: 'bob-dev', status: 'In Progress' }, 'alice-dev', false).phase, 'takeover');
});

test('Take over the WHOLE ticket: assigned to me, every repository of its PRs and branches recorded, then Continue at once', async () => {
  const r = takeoverRig();
  const out = await r.ctl.takeOverWhole('ABC-1', ['acme/api', 'acme/web', 'acme/api']);
  assert.deepEqual(out, { status: 'started' });
  assert.deepEqual(r.calls, ['assign ABC-1 alice-dev', 'life.start ABC-1', 'life.start ABC-1', 'startDev ABC-1']);
  assert.deepEqual(r.store.pending('ABC-1'), { from: 'bob-dev', at: 5, repos: ['acme/api', 'acme/web'] });
});

test('Takeover this branch: assigned to me, the one repository and the one branch recorded, then Continue', async () => {
  const r = takeoverRig();
  const out = await r.ctl.takeOverWhole('ABC-1', ['acme/web'], { branch: 'feature/ABC-1-web' });
  assert.deepEqual(out, { status: 'started' });
  assert.deepEqual(r.store.pending('ABC-1'), { from: 'bob-dev', at: 5, repos: ['acme/web'], branch: 'feature/ABC-1-web' });
});

test('Start (N): the Jira steps of starts launched at once go one at a time; a step Jira refused for its rate limit (429) is tried again; nothing else is', async () => {
  const slept: number[] = [];
  const turn = jiraTurns({ gapMs: 5, waitMs: 100, retries: 2, sleep: async (ms) => void slept.push(ms) });
  let inside = 0;
  let most = 0;
  const tries = new Map<string, number>();
  const step = (key: string, answers: ({ status: string; message?: string } | Error)[]) => async () => {
    inside++;
    most = Math.max(most, inside);
    await new Promise((r) => setTimeout(r, 2));
    inside--;
    const n = tries.get(key) ?? 0;
    tries.set(key, n + 1);
    const a = answers[Math.min(n, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return a;
  };
  const [a, b, c, d] = await Promise.all([
    turn(step('ABC-1', [{ status: 'moved' }])),
    turn(step('ABC-2', [{ status: 'error', message: 'Moving ABC-2 to In Progress failed: HTTP 429: Too Many Requests' }, { status: 'moved' }])),
    turn(step('ABC-3', [new Error('HTTP 429: rate limit'), { status: 'already' }])),
    turn(step('ABC-4', [{ status: 'error', message: 'Moving ABC-4 to In Progress failed: HTTP 403' }])),
  ]);
  assert.equal(most, 1, 'never two Jira steps at once');
  assert.deepEqual([a.status, b.status, c.status, d.status], ['moved', 'moved', 'already', 'error']);
  assert.deepEqual([...tries.values()], [1, 2, 2, 1], 'only the rate-limited ones were tried again');
  assert.ok(slept.includes(100), 'the retry waited');
  // a rate limit that does not clear is given up after the retries, with Jira's own words
  const stuck = await turn(step('ABC-5', [{ status: 'error', message: 'HTTP 429' }]));
  assert.equal(stuck.status, 'error');
  assert.equal(tries.get('ABC-5'), 3);
});
