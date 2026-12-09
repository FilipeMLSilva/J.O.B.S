// Backlog refine-first: the trigger, the toast, the queued refine, the tracking, the writes and the start warning. Fakes only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApprovalPort } from '../autonomy/approvals.js';
import type { Board, BoardTicket, StoredEvent } from '../inbox/feedTypes.js';
import { CMD_TICKET_REFINE } from '../notify/actions.js';
import { ev, rig } from '../notify/fakes.js';
import type { Approved, ApprovalRequest, ViewerApprovals } from '../viewers/approvals.js';
import type { BacklogJira } from '../viewers/jira.js';
import { FakeJira } from '../jira/fakeJira.js';
import { PortViewerJira } from '../viewers/jira.js';
import { TicketActions } from '../viewers/ticketActions.js';
import { MemoryTransitionMemory } from '../viewers/transitions.js';
import { BacklogRefiner, questionsComment, type BacklogRefinerDeps } from './refiner.js';
import { createStartGate } from './startGate.js';
import { MemoryBacklogStore } from './store.js';
import { markBacklog, readBacklogSettings } from './trigger.js';
import { badgeOf, type BacklogRecord } from './types.js';

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

const ticket = (key: string, over: Partial<BoardTicket> = {}): BoardTicket => ({ key, summary: `${key} title`, status: 'Backlog', assignee: null, url: '', sprint: false, issuetype: 'Task', ...over });
const board = (...tickets: BoardTicket[]): Board => ({ fetchedAt: 0, projectKey: 'ABC', tickets });
const added = (key: string, title = 'Trim the cache'): StoredEvent => ev('ticket_added', { kind: 'ticket', item: key, title, summary: `${key} was added.` });

// ---- the trigger ------------------------------------------------------------------------------------------------------

test('a new ticket in the backlog is marked: "New in backlog: KEY title"', () => {
  const [out] = markBacklog([added('ABC-205')], board(ticket('ABC-205')), { settings: { refineTypes: [] } });
  assert.equal(out!.backlog, true);
  assert.equal(out!.summary, 'New in backlog: ABC-205 Trim the cache');
});

test('a ticket created into the sprint, a done one, or one that already has a record is not marked', () => {
  const events = [added('ABC-1'), added('ABC-2'), added('ABC-3')];
  const b = board(ticket('ABC-1', { sprint: true }), ticket('ABC-2', { status: 'Done' }), ticket('ABC-3'));
  const out = markBacklog(events, b, { settings: { refineTypes: [] }, known: (k) => k === 'ABC-3' });
  assert.deepEqual(out.map((e) => e.backlog ?? false), [false, false, false]);
});

test('jobs.backlog.refineTypes defaults to every type; a list narrows it (case-insensitive) and a type the board did not give is out', () => {
  assert.deepEqual(readBacklogSettings(() => undefined), { refineTypes: [] });
  assert.deepEqual(readBacklogSettings(() => ['Task', ' ', 7]), { refineTypes: ['Task'] });
  const b = board(ticket('ABC-1', { issuetype: 'Bug' }), ticket('ABC-2', { issuetype: 'task' }), ticket('ABC-3', { issuetype: undefined }));
  const out = markBacklog([added('ABC-1'), added('ABC-2'), added('ABC-3')], b, { settings: { refineTypes: ['Task'] } });
  assert.deepEqual(out.map((e) => e.backlog ?? false), [false, true, false]);
  const all = markBacklog([added('ABC-1'), added('ABC-3')], b, { settings: { refineTypes: [] } });
  assert.deepEqual(all.map((e) => e.backlog ?? false), [true, true]);
});

test('refine-first applies to every issue type and every Jira key by default: Task, Story, Bug, Epic, Sub-task, a custom type, and no type at all', () => {
  const kinds: [string, string | undefined][] = [['ABC-1234', 'Task'], ['TESTING-123', 'Story'], ['ABC-3', 'Bug'], ['XY9-4', 'Epic'], ['ABC-5', 'Sub-task'], ['ABC-6', 'Technical Debt'], ['TASK-7', 'Improvement'], ['ABC-8', undefined]];
  const b = board(...kinds.map(([k, t]) => ticket(k, { issuetype: t })));
  const out = markBacklog(kinds.map(([k]) => added(k)), b, { settings: readBacklogSettings(() => undefined) });
  assert.deepEqual(out.map((e) => e.backlog ?? false), kinds.map(() => true));
  assert.deepEqual(out.map((e) => e.summary), kinds.map(([k]) => `New in backlog: ${k} Trim the cache`));
});

test('other events pass through untouched', () => {
  const status = ev('status_changed', { kind: 'ticket', item: 'ABC-205' });
  assert.deepEqual(markBacklog([status], board(ticket('ABC-205')), { settings: { refineTypes: [] } }), [status]);
  assert.deepEqual(markBacklog([added('ABC-205')], undefined, { settings: { refineTypes: [] } }).map((e) => e.backlog), [undefined]);
});

// ---- the toast --------------------------------------------------------------------------------------------------------

test('one non-blocking toast per new backlog ticket, with the quick action; a burst on the same ticket coalesces', async () => {
  const r = rig({ updatesTrayOnly: false });
  r.commands.registered.add(CMD_TICKET_REFINE);
  r.svc.ingest(markBacklog([added('ABC-205')], board(ticket('ABC-205')), { settings: { refineTypes: [] } }));
  assert.equal(r.toasts.length, 1);
  assert.equal(r.toasts[0]!.text, 'New in backlog: ABC-205 Trim the cache');
  assert.deepEqual(r.toasts[0]!.buttons.map((b) => b.label), ['Refine', 'Open'], 'the one Refine (the mode decides), never Refine in PO mode');
  r.clock.advance(5_000);
  r.svc.ingest([ev('status_changed', { kind: 'ticket', item: 'ABC-205' })]);
  assert.equal(r.toasts.length, 1, 'inside the coalescing window: no second toast yet');
  r.svc.activate(r.toasts[0]!.entryId, 'refine');
  await flush();
  assert.deepEqual(r.commands.calls, [{ command: CMD_TICKET_REFINE, args: { key: 'ABC-205' } }]);
});

test('a plain new ticket on the board keeps the old toast with no refine button', () => {
  const r = rig({ updatesTrayOnly: false });
  r.svc.ingest([added('ABC-9')]);
  assert.equal(r.toasts[0]!.buttons.map((b) => b.id).join(), 'open');
});

test('clicking Refine never waits: a command that never returns holds nothing', () => {
  const r = rig({ updatesTrayOnly: false });
  r.commands.registered.add(CMD_TICKET_REFINE);
  r.commands.hold = new Promise(() => undefined);
  r.svc.ingest(markBacklog([added('ABC-205')], board(ticket('ABC-205')), { settings: { refineTypes: [] } }));
  r.svc.activate(r.toasts[0]!.entryId, 'refine'); // returns at once
  assert.equal(r.svc.entry(r.toasts[0]!.entryId)!.read, true);
});

// ---- the refine -------------------------------------------------------------------------------------------------------

interface Call {
  method: string;
  params: Record<string, unknown>;
}

function sidecarRig(opts: { busyPolls?: number; running?: boolean; modelAnswers?: number; mode?: string; questions?: { id: string; prompt: string; kind: string; answered: boolean }[]; refined?: boolean } = {}) {
  const calls: Call[] = [];
  const state = { mode: opts.mode ?? 'dev', polls: 0 };
  const questions = opts.questions ?? [
    { id: 'q1', prompt: '"fast" is vague. What exactly should it be?', kind: 'vague', answered: false },
    { id: 'q2', prompt: 'What does "Berth Tier" mean here?', kind: 'term', answered: false },
    { id: 'q3', prompt: 'How will we know this story is done?', kind: 'acceptance_criteria', answered: false },
  ];
  const busy = (): boolean => state.polls <= (opts.busyPolls ?? 0);
  return {
    calls,
    state,
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        const p = (params ?? {}) as Record<string, unknown>;
        calls.push({ method, params: p });
        switch (method) {
          case 'mode/get':
            state.polls += 1;
            return { mode: state.mode, pendingCount: opts.running ? 0 : busy() ? 1 : 0, tasksRunning: opts.running && busy() ? 1 : 0 } as T;
          case 'decision/list':
            return { pending: [{ id: 'd1', ticketId: 'ABC-101', payload: { question: 'Post the drafted review?' } }] } as T;
          case 'mode/init':
            return { mode: state.mode } as T;
          case 'mode/set':
            state.mode = String(p.mode);
            return { ok: true, mode: state.mode } as T;
          case 'po/refineStart':
            return { status: 'awaiting_answer', sessionId: 'sess-1', modelAnswers: opts.modelAnswers ?? 1, budgetStop: null } as T;
          case 'po/refineSnapshot':
            return (opts.refined ? { status: 'done', storyText: 'As a boat owner I want x so that y.' } : { status: 'open', questions }) as T;
          case 'viewers/handoffBegin':
            return { status: 'go', handoffId: 'h1' } as T;
          default:
            return {} as T;
        }
      },
    },
  };
}

function approvalsRig(answer: boolean) {
  const asked: ApprovalRequest[] = [];
  const approvals: ViewerApprovals = {
    async request(req) {
      asked.push(req);
      return answer ? ({ kind: req.kind, title: req.title, automatic: false } as unknown as Approved) : undefined;
    },
  };
  return { asked, approvals };
}

function refinerRig(over: Partial<Parameters<typeof sidecarRig>[0]> & { approve?: boolean; breakage?: BacklogRefinerDeps['breakage'] } = {}) {
  const sc = sidecarRig(over);
  const ap = approvalsRig(over.approve ?? true);
  const store = new MemoryBacklogStore();
  const said: string[] = [];
  const queued: string[] = [];
  const traces: string[] = [];
  const comments: { key: string; text: string }[] = [];
  const texts: { key: string; text: string }[] = [];
  const jira: BacklogJira = {
    async comment(_a, key, text) {
      comments.push({ key, text });
    },
    async updateDescription(_a, key, text) {
      texts.push({ key, text });
    },
  };
  const refiner = new BacklogRefiner({
    sidecar: sc.sidecar,
    storagePath: '/store',
    store,
    tickets: { getTicket: async (key) => ({ title: `${key} Berth search should be fast`, description: 'As a boat owner I want fast results.' }) },
    approvals: ap.approvals,
    jira,
    trace: (l) => traces.push(l),
    announce: (key, text) => said.push(`${key}|${text}`),
    onQueued: (m) => queued.push(m),
    sleep: async () => undefined,
    pollMs: 1,
    ...(over.breakage ? { breakage: over.breakage } : {}),
  });
  return { ...sc, ...ap, store, said, queued, traces, comments, texts, refiner };
}

test('refine: runs the checker in PO mode, stores the ambiguities and the missing criteria, returns to Dev, comments after approval', async () => {
  const r = refinerRig();
  const out = await r.refiner.refine('ABC-205');
  assert.equal(out.status, 'refined');
  assert.ok(out.status === 'refined' && out.ambiguities === 2 && out.missingAccs === 1 && out.comment === 'posted');
  const rec = r.store.get('ABC-205')!;
  assert.equal(rec.ambiguities.length, 2);
  assert.equal(rec.missingAccs.length, 1);
  assert.equal(badgeOf(rec).label, '3 open ambiguities');
  const modes = r.calls.filter((c) => c.method === 'mode/set').map((c) => c.params.mode);
  assert.deepEqual(modes, ['po', 'dev', 'po', 'dev'], 'PO for the check, back to Dev, PO for the comment, back to Dev');
  assert.equal(r.state.mode, 'dev');
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0]!.kind, 'backlog-comment');
  assert.match(r.comments[0]!.text, /Ambiguities:\n- "fast" is vague[\s\S]*Missing acceptance criteria:\n- How will we know/);
  const begin = r.calls.find((c) => c.method === 'viewers/handoffBegin')!;
  assert.equal(begin.params.purpose, 'backlog-comment');
});

test('refine: while work is running it QUEUES (says what it waits for, touches no mode), then runs by itself', async () => {
  const r = refinerRig({ busyPolls: 3, running: true });
  const out = await r.refiner.refine('ABC-205');
  assert.equal(out.status, 'refined');
  assert.match(r.queued[0]!, /^Refine in PO mode is waiting for: the running pipeline to finish, answer it and this continues\./);
  const firstSet = r.calls.findIndex((c) => c.method === 'mode/set');
  assert.ok(r.calls.slice(0, firstSet).filter((c) => c.method === 'mode/get').length >= 4, 'it looked until the lock was free before it switched');
  assert.equal(r.calls.filter((c) => c.method === 'po/refineStart').length, 1);
});

test('refine: a pending decision queues it the same way', async () => {
  const r = refinerRig({ busyPolls: 2 });
  await r.refiner.refine('ABC-205');
  assert.match(r.queued[0]!, /waiting for: ABC-101: Post the drafted review\?/);
});

test('refine: if the lock never opens it gives up, writes nothing and changes no mode', async () => {
  const r = refinerRig({ busyPolls: 1_000_000 });
  const refiner = new BacklogRefiner({ ...(r.refiner as unknown as { deps: BacklogRefinerDeps }).deps, maxWaitMs: 0 });
  const out = await refiner.refine('ABC-205');
  assert.equal(out.status, 'queued');
  assert.equal(r.calls.filter((c) => c.method === 'mode/set' || c.method === 'po/refineStart').length, 0);
});

test('refine: a declined comment writes nothing to Jira but the ambiguities stay stored', async () => {
  const r = refinerRig({ approve: false });
  const out = await r.refiner.refine('ABC-205');
  assert.ok(out.status === 'refined' && out.comment === 'declined');
  assert.equal(r.comments.length, 0);
  assert.equal(r.calls.filter((c) => c.method === 'viewers/handoffBegin').length, 0);
  assert.equal(r.store.get('ABC-205')!.ambiguities.length, 2);
});

test('refine: a ticket with nothing open is "refined" and posts no comment', async () => {
  const r = refinerRig({ questions: [] });
  const out = await r.refiner.refine('ABC-205');
  assert.ok(out.status === 'refined' && out.open === 0 && out.badge.label === 'refined' && out.comment === 'none');
  assert.equal(r.asked.length, 0);
});

test('refine: a fallback (no model answered) reports, and still stores what the rules found', async () => {
  const reports: string[][] = [];
  const r = refinerRig({ modelAnswers: 0, breakage: async (a, s) => (reports.push([a, s]), '/reports/x.md') });
  const out = await r.refiner.refine('ABC-205');
  assert.ok(out.status === 'refined' && /no model answered/.test(out.fallback ?? ''));
  assert.deepEqual(reports, [['backlog-refine', 'scan']]);
  assert.ok(r.store.get('ABC-205')!.fallback);
});

test('refine: a failure reports with closed words only, announces it, and returns to the mode it found', async () => {
  const reports: string[][] = [];
  const r = refinerRig({ breakage: async (a, s) => (reports.push([a, s]), '/reports/y.md') });
  const failing = {
    request: async <T>(method: string, params: unknown): Promise<T> => {
      if (method === 'po/refineStart') throw new Error('the model host is gone');
      return r.sidecar.request<T>(method, params);
    },
  };
  const refiner = new BacklogRefiner({ ...(r.refiner as unknown as { deps: BacklogRefinerDeps }).deps, sidecar: failing });
  const out = await refiner.refine('ABC-205');
  assert.equal(out.status, 'error');
  assert.match(out.status === 'error' ? out.message : '', /breakage report was written to \/reports\/y\.md/);
  assert.deepEqual(reports, [['backlog-refine', 'scan']]);
  assert.equal(r.state.mode, 'dev');
  assert.equal(r.store.get('ABC-205'), undefined);
});

test('refine: PO mode already on is left on (nothing to return to)', async () => {
  const r = refinerRig({ mode: 'po', approve: false });
  await r.refiner.refine('ABC-205');
  assert.equal(r.calls.filter((c) => c.method === 'mode/set').length, 0);
  assert.equal(r.state.mode, 'po');
});

test('writeRefined: needs a finished session, asks first, writes in PO mode with the marker path, records it', async () => {
  const r = refinerRig({ refined: true });
  r.store.put({ key: 'ABC-205', sessionId: 'sess-1', refinedAt: 1, ambiguities: [{ id: 'q1', prompt: 'p', kind: 'vague' }], missingAccs: [], startChoices: [], writes: [] });
  const out = await r.refiner.writeRefined('ABC-205');
  assert.equal(out.status, 'written');
  assert.equal(r.asked[0]!.kind, 'backlog-text');
  assert.equal(r.texts[0]!.text, 'As a boat owner I want x so that y.');
  assert.equal(r.calls.find((c) => c.method === 'viewers/handoffBegin')!.params.purpose, 'backlog-text');
  assert.equal(r.store.get('ABC-205')!.writes[0]!.kind, 'text');
  const none = await refinerRig().refiner.writeRefined('ABC-999');
  assert.equal(none.status, 'nothing');
});

test('questionsComment lists ambiguities, then missing criteria, and only the checker\'s own words', () => {
  const text = questionsComment({ ambiguities: [{ id: 'q1', prompt: 'A?', kind: 'vague' }], missingAccs: [{ id: 'q2', prompt: 'B?', kind: 'acceptance_criteria' }] });
  assert.equal(text, 'Questions to settle before development (found by the J.O.B.S backlog refinement):\n\nAmbiguities:\n- A?\n\nMissing acceptance criteria:\n- B?');
});

// ---- the start warning ------------------------------------------------------------------------------------------------

function gateRig(answer: boolean, autonomous = false) {
  const store = new MemoryBacklogStore();
  const record: BacklogRecord = { key: 'ABC-205', sessionId: 's', refinedAt: 1, ambiguities: [{ id: 'q1', prompt: 'What is fast?', kind: 'vague' }, { id: 'q2', prompt: 'What is a tier?', kind: 'term' }], missingAccs: [], startChoices: [], writes: [] };
  store.put(record);
  const asked: string[] = [];
  const traced: string[] = [];
  const port = createApprovalPort({ ask: async (title) => (asked.push(title), answer), autonomous: () => autonomous, allowPushAndPr: () => false });
  return { store, asked, traced, gate: createStartGate({ store, port, trace: (l) => traced.push(l), now: () => 42 }) };
}

test('start: open ambiguities warn; "Resolve first" stops the run and the choice is recorded', async () => {
  const g = gateRig(false);
  const out = await g.gate('ABC-205');
  assert.ok(!out.go && /Resolve them first/.test(out.reason));
  assert.match(g.asked[0]!, /ABC-205 has 2 open ambiguities/);
  assert.deepEqual(g.store.get('ABC-205')!.startChoices, [{ at: 42, choice: 'resolve-first', open: 2, how: 'asked' }]);
});

test('start: "Start anyway" goes on and the choice is recorded', async () => {
  const g = gateRig(true);
  assert.deepEqual(await g.gate('ABC-205'), { go: true });
  assert.equal(g.store.get('ABC-205')!.startChoices[0]!.choice, 'start-anyway');
});

test('start: autonomous mode answers inside the port (Start anyway), recorded as autonomous', async () => {
  const g = gateRig(false, true);
  assert.deepEqual(await g.gate('ABC-205'), { go: true });
  assert.equal(g.asked.length, 0);
  assert.deepEqual(g.store.get('ABC-205')!.startChoices[0], { at: 42, choice: 'start-anyway', open: 2, how: 'autonomous' });
});

test('start: a ticket that was never refined, or has nothing open, starts without asking', async () => {
  const g = gateRig(false);
  assert.deepEqual(await g.gate('ABC-777'), { go: true });
  g.store.put({ ...g.store.get('ABC-205')!, ambiguities: [], missingAccs: [] });
  assert.deepEqual(await g.gate('ABC-205'), { go: true });
  assert.equal(g.asked.length, 0);
});

test('start: an ambiguity answered since is not warned about (the gate re-reads the session first)', async () => {
  const g = gateRig(false);
  const sync = async (key: string): Promise<BacklogRecord | undefined> => ({ ...g.store.get(key)!, ambiguities: [], missingAccs: [] });
  const port = createApprovalPort({ ask: async () => false, autonomous: () => false, allowPushAndPr: () => false });
  const gate = createStartGate({ store: g.store, port, trace: () => undefined, sync });
  assert.deepEqual(await gate('ABC-205'), { go: true });
});

// ---- the Ticket Viewer's badge, and the writes' provenance ---------------------------------------------------------------

function cardFor(badge: ReturnType<typeof badgeOf> | undefined, status = 'To Do') {
  const tickets = new TicketActions({
    board: { load: async () => ({ tickets: [], me: 'alice-dev' }), issue: async (key) => ({ key, summary: 'Berth search should be fast', status, assignee: 'alice-dev', description: '' }) },
    jira: { transitions: async () => [], assign: async () => undefined, transition: async () => undefined, create: async () => undefined },
    approvals: { request: async () => undefined },
    transitions: () => ({}),
    memory: new MemoryTransitionMemory(),
    chooseTransition: async () => undefined,
    ...(badge ? { refinement: async () => badge } : {}),
    trace: () => undefined,
  });
  return tickets.open('ABC-205');
}

test('the Jira comment and text writes go to the Jira client with their run id and refuse any other kind of approval', async () => {
  const fake = new FakeJira();
  const jira = new PortViewerJira(fake);
  const grant = (kind: Approved['kind']): Approved => ({ kind, title: 't', automatic: false }) as unknown as Approved;
  await jira.comment(grant('backlog-comment'), 'ABC-205', 'Questions: ...', 'run-1');
  assert.deepEqual([fake.calls[0]!.op, fake.calls[0]!.args.key, fake.calls[0]!.args.text, fake.calls[0]!.args.runId], ['comment', 'ABC-205', 'Questions: ...', 'run-1']);
  await jira.updateDescription(grant('backlog-text'), 'ABC-205', 'The story.', 'run-2');
  assert.deepEqual([fake.calls[1]!.op, fake.calls[1]!.args.description, fake.calls[1]!.args.runId], ['editIssue', 'The story.', 'run-2']);
  await assert.rejects(jira.comment(grant('po-handoff-create'), 'ABC-205', 'x', 'run-3'), /cannot make this Jira write/);
  await assert.rejects(jira.updateDescription(grant('backlog-comment'), 'ABC-205', 'x', 'run-4'), /cannot make this Jira write/);
  assert.equal(fake.writes().length, 2);

});

test('Mark as refined reads as refined whatever the checker found, a new refine record drops it, and the store can forget a record', async () => {
  const { markRefined } = await import('./types.js');
  const fresh = markRefined(undefined, 'ABC-1', 5);
  assert.deepEqual(fresh, { key: 'ABC-1', refinedAt: 5, ambiguities: [], missingAccs: [], startChoices: [], writes: [], markedRefined: 5 });
  assert.deepEqual(badgeOf(fresh), { state: 'refined', open: 0, label: 'marked refined' });
  const open: BacklogRecord = { key: 'ABC-2', refinedAt: 1, ambiguities: [{ id: 'q1', prompt: 'which host?', kind: 'vague' }], missingAccs: [], startChoices: [], writes: [] };
  assert.equal(badgeOf(open).state, 'open');
  const marked = markRefined(open, 'ABC-2', 9);
  assert.equal(badgeOf(marked).state, 'refined');
  assert.equal(marked.ambiguities.length, 1, 'what the checker found is kept');
  const { markedRefined: _m, ...unmarked } = marked;
  assert.equal(badgeOf(unmarked).state, 'open', 'without the mark it is what the checker says again');
  const store = new MemoryBacklogStore();
  store.put(fresh);
  store.remove('ABC-1');
  store.remove('ABC-404');
  assert.equal(store.get('ABC-1'), undefined);
  assert.equal(badgeOf(store.get('ABC-1')).state, 'not-refined');
});

test('The file store forgets a record on disk and keeps the others', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { FileBacklogStore } = await import('./store.js');
  const { markRefined } = await import('./types.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-backlog-'));
  try {
    const store = new FileBacklogStore(dir);
    store.put(markRefined(undefined, 'ABC-1', 1));
    store.put(markRefined(undefined, 'ABC-2', 2));
    store.remove('ABC-1');
    assert.equal(new FileBacklogStore(dir).get('ABC-1'), undefined);
    assert.equal(new FileBacklogStore(dir).get('ABC-2')?.markedRefined, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
