// The double-check's two refiner entry points (items 21-24): findAmbiguities (reuse the refine-first record, or run the PO
// checker once and DISCARD the session) and postDoubleCheckQuestions (the approval-gated comment). Fakes only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira } from '../jira/fakeJira.js';
import type { Approved, ApprovalRequest, ViewerApprovals } from '../viewers/approvals.js';
import { PortViewerJira } from '../viewers/jira.js';
import { BacklogRefiner } from './refiner.js';
import { MemoryBacklogStore } from './store.js';
import type { BacklogRecord } from './types.js';

interface Call {
  method: string;
  params: Record<string, unknown>;
}

interface RigOpts {
  busy?: boolean;
  mode?: string;
  refuseSwitch?: boolean;
  startThrows?: boolean;
  startRefused?: boolean;
  snapshot?: unknown;
  approve?: boolean;
  record?: BacklogRecord;
  /** The Refine by Devs label the technical refinement takes off. */
  refineLabel?: string;
}

const QUESTIONS = [
  { id: 'q1', prompt: '"fast" is vague. What exactly should it be?', kind: 'vague', answered: false },
  { id: 'q2', prompt: 'How will we know this story is done?', kind: 'acceptance_criteria', answered: false },
  { id: 'q3', prompt: 'Already answered?', kind: 'term', answered: true },
];

function rig(opts: RigOpts = {}) {
  const calls: Call[] = [];
  const state = { mode: opts.mode ?? 'dev' };
  const store = new MemoryBacklogStore();
  if (opts.record) store.put(opts.record);
  const asked: ApprovalRequest[] = [];
  const approvals: ViewerApprovals = {
    async request(req) {
      asked.push(req);
      return opts.approve === false ? undefined : ({ kind: req.kind, title: req.title, automatic: false } as unknown as Approved);
    },
  };
  const fake = new FakeJira();
  const traces: string[] = [];
  const sidecar = {
    async request<T>(method: string, params: unknown): Promise<T> {
      const p = (params ?? {}) as Record<string, unknown>;
      calls.push({ method, params: p });
      switch (method) {
        case 'mode/get':
          return { mode: state.mode, pendingCount: opts.busy ? 1 : 0, tasksRunning: 0 } as T;
        case 'decision/list':
          return { pending: [{ id: 'd1', ticketId: 'ABC-101', payload: { question: 'Post the drafted review?' } }] } as T;
        case 'mode/init':
          return { mode: state.mode } as T;
        case 'mode/set':
          if (opts.refuseSwitch && p.mode === 'po') return { ok: false, message: 'the mode lock holds' } as T;
          state.mode = String(p.mode);
          return { ok: true, mode: state.mode } as T;
        case 'po/refineStart':
          if (opts.startThrows) throw new Error('sidecar exploded');
          return (opts.startRefused ? { status: 'refused', reason: 'budget' } : { status: 'awaiting_answer', sessionId: 'sess-9', modelAnswers: 1 }) as T;
        case 'po/refineSnapshot':
          return (opts.snapshot ?? { status: 'open', questions: QUESTIONS }) as T;
        case 'viewers/handoffBegin':
          return { status: 'go', handoffId: 'h1' } as T;
        default:
          return {} as T;
      }
    },
  };
  const refiner = new BacklogRefiner({
    sidecar,
    storagePath: '/store',
    store,
    tickets: { getTicket: async () => ({ title: 'T' }) },
    approvals,
    jira: new PortViewerJira(fake),
    ...(opts.refineLabel ? { refineLabel: () => opts.refineLabel } : {}),
    trace: (l) => traces.push(l),
    announce: () => undefined,
    sleep: async () => undefined,
    pollMs: 1,
  });
  return { refiner, calls, state, store, asked, fake, traces };
}

const methods = (calls: Call[]): string[] => calls.map((c) => c.method);
const record = (over: Partial<BacklogRecord> = {}): BacklogRecord => ({ key: 'ABC-1', sessionId: 'old-sess', refinedAt: 1, ambiguities: [{ id: 'q1', prompt: 'Stored question', kind: 'vague' }], missingAccs: [], startChoices: [], writes: [], ...over });

// --- 21. With a refine-first record ------------------------------------------------------------------------------------------

test('with a record: the open questions come back after a sync and po/refineStart is never called', async () => {
  const r = rig({ record: record() });
  const found = await r.refiner.findAmbiguities('ABC-1', 'story text');
  assert.deepEqual(found, [
    { prompt: '"fast" is vague. What exactly should it be?', kind: 'vague' },
    { prompt: 'How will we know this story is done?', kind: 'acceptance_criteria' },
  ]);
  assert.ok(methods(r.calls).includes('po/refineSnapshot'), 'it synced with the session first');
  assert.ok(!methods(r.calls).includes('po/refineStart'));
  assert.ok(!methods(r.calls).includes('po/refineDiscard'), 'the refine-first session is kept');
  assert.ok(!methods(r.calls).includes('mode/set'), 'no mode switch for a reuse');
});

test('with a record whose questions were all answered since: an empty list, not undefined', async () => {
  const r = rig({ record: record(), snapshot: { status: 'done', storyText: 'x' } });
  assert.deepEqual(await r.refiner.findAmbiguities('ABC-1', 'story text'), []);
  assert.ok(!methods(r.calls).includes('po/refineStart'));
});

// --- 22. Without a record ------------------------------------------------------------------------------------------------------

test('without a record: refineStart, refineSnapshot, refineDiscard in that order, nothing stored, no Jira call, mode restored', async () => {
  const r = rig();
  const found = await r.refiner.findAmbiguities('ABC-2', 'story text');
  assert.deepEqual(found, [
    { prompt: '"fast" is vague. What exactly should it be?', kind: 'vague' },
    { prompt: 'How will we know this story is done?', kind: 'acceptance_criteria' },
  ], 'answered questions are left out');
  const order = methods(r.calls).filter((m) => m.startsWith('po/'));
  assert.deepEqual(order, ['po/refineStart', 'po/refineSnapshot', 'po/refineDiscard']);
  assert.equal(r.calls.find((c) => c.method === 'po/refineDiscard')!.params.sessionId, 'sess-9');
  assert.equal(r.calls.find((c) => c.method === 'po/refineStart')!.params.storyText, 'story text');
  assert.equal(r.store.get('ABC-2'), undefined, 'no record is written');
  assert.equal(r.fake.calls.length, 0, 'no Jira call at all');
  assert.deepEqual(r.calls.filter((c) => c.method === 'mode/set').map((c) => c.params.mode), ['po', 'dev']);
  assert.equal(r.state.mode, 'dev');
});

test('a session that finished at once gives an empty list; a snapshot that went missing gives undefined; both are still discarded', async () => {
  const done = rig({ snapshot: { status: 'done' } });
  assert.deepEqual(await done.refiner.findAmbiguities('ABC-2', 't'), []);
  assert.ok(methods(done.calls).includes('po/refineDiscard'));
  const gone = rig({ snapshot: { status: 'missing' } });
  assert.equal(await gone.refiner.findAmbiguities('ABC-2', 't'), undefined);
  assert.ok(methods(gone.calls).includes('po/refineDiscard'));
});

// --- 23. Cannot run -----------------------------------------------------------------------------------------------------------

test('work still pending after waitMs: undefined, and nothing ran or changed mode', async () => {
  const r = rig({ busy: true });
  assert.equal(await r.refiner.findAmbiguities('ABC-2', 't', 0), undefined);
  assert.ok(!methods(r.calls).some((m) => m === 'mode/set' || m.startsWith('po/')));
  assert.equal(r.state.mode, 'dev');
});

test('a refused mode switch: undefined, no checker, mode unchanged', async () => {
  const r = rig({ refuseSwitch: true });
  assert.equal(await r.refiner.findAmbiguities('ABC-2', 't'), undefined);
  assert.ok(!methods(r.calls).includes('po/refineStart'));
  assert.equal(r.state.mode, 'dev');
});

test('the checker throws: undefined, traced, and the mode is restored', async () => {
  const r = rig({ startThrows: true });
  assert.equal(await r.refiner.findAmbiguities('ABC-2', 't'), undefined);
  assert.match(r.traces.join('\n'), /story checker failed - sidecar exploded/);
  assert.equal(r.state.mode, 'dev');
  assert.deepEqual(r.calls.filter((c) => c.method === 'mode/set').map((c) => c.params.mode), ['po', 'dev']);
});

test('the checker is refused (budget): undefined, mode restored', async () => {
  const r = rig({ startRefused: true });
  assert.equal(await r.refiner.findAmbiguities('ABC-2', 't'), undefined);
  assert.equal(r.state.mode, 'dev');
});

test('it leaves a PO session the person was already in as it found it', async () => {
  const r = rig({ mode: 'po' });
  await r.refiner.findAmbiguities('ABC-2', 't');
  assert.equal(r.state.mode, 'po');
  assert.ok(!methods(r.calls).includes('mode/set'));
});

// --- 24. postDoubleCheckQuestions -----------------------------------------------------------------------------------------------

test('empty or blank text is "nothing": no approval, no Jira, no sidecar', async () => {
  const r = rig();
  for (const text of ['', '   \n ']) {
    const out = await r.refiner.postDoubleCheckQuestions('ABC-1', text);
    assert.equal(out.status, 'nothing');
  }
  assert.equal(r.asked.length, 0);
  assert.equal(r.calls.length, 0);
  assert.equal(r.fake.calls.length, 0);
});

test('a declined approval calls no Jira write and no sidecar write window', async () => {
  const r = rig({ approve: false });
  const out = await r.refiner.postDoubleCheckQuestions('ABC-1', '- What is fast?');
  assert.deepEqual(out, { status: 'declined', message: 'Declined. Nothing was written to Jira.' });
  assert.equal(r.asked.length, 1);
  assert.equal(r.fake.writes().length, 0);
  assert.ok(!methods(r.calls).includes('viewers/handoffBegin'));
  assert.ok(!methods(r.calls).includes('mode/set'));
});

test('an approved one asks first with the comment shown, then writes it once in PO mode and returns to Dev', async () => {
  const r = rig({ record: record() });
  const text = 'Questions to settle before development (found by the J.O.B.S double-check):\n\n- What is fast?';
  const out = await r.refiner.postDoubleCheckQuestions('ABC-1', `  ${text}  `);
  assert.deepEqual(out, { status: 'written', key: 'ABC-1' });
  assert.equal(r.asked[0]!.kind, 'backlog-comment');
  assert.match(r.asked[0]!.detail ?? '', /- What is fast\?/, 'the approval shows the comment');
  assert.match(r.asked[0]!.detail ?? '', /Written by J\.O\.B\.S/, 'and says it is marked');
  const writes = r.fake.writes();
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.op, 'comment');
  assert.equal(writes[0]!.args.key, 'ABC-1');
  assert.equal(writes[0]!.args.text, text, 'trimmed');
  assert.deepEqual(r.calls.filter((c) => c.method === 'mode/set').map((c) => c.params.mode), ['po', 'dev']);
  assert.equal(r.calls.find((c) => c.method === 'viewers/handoffBegin')!.params.purpose, 'backlog-comment');
  assert.equal(r.store.get('ABC-1')!.writes.at(-1)!.kind, 'comment');
});

test('the approval order: the approval is asked BEFORE the sidecar is touched (skipping it would write unasked)', async () => {
  const order: string[] = [];
  const r = rig();
  const orig = r.refiner as unknown as { deps: { approvals: ViewerApprovals; sidecar: { request: (m: string, p: unknown) => Promise<unknown> } } };
  const ask = orig.deps.approvals.request.bind(orig.deps.approvals);
  orig.deps.approvals.request = async (req) => { order.push('approval'); return ask(req); };
  const side = orig.deps.sidecar.request.bind(orig.deps.sidecar);
  orig.deps.sidecar.request = async (m, p) => { order.push(m); return side(m, p); };
  await r.refiner.postDoubleCheckQuestions('ABC-1', '- Q?');
  assert.equal(order[0], 'approval');
});

// --- the developers' technical refinement ----------------------------------------------------------------------------------

import { techRefinementComment, techRefinementOf } from './techRefine.js';

test('A technical refinement is checked (key, feasibility, summary; prior work when it says it needs some) and its comment leaves empty sections out', () => {
  assert.match((techRefinementOf({ goal: 'g', feasibility: 'feasible', summary: 's' }) as { error: string }).error, /ticketKey/);
  assert.match((techRefinementOf({ ticketKey: 'ABC-1', feasibility: 'feasible', summary: 's' }) as { error: string }).error, /goal/, 'it starts from the goal');
  assert.match((techRefinementOf({ ticketKey: 'ABC-1', goal: 'g', feasibility: 'maybe', summary: 's' }) as { error: string }).error, /feasibility/);
  assert.match((techRefinementOf({ ticketKey: 'ABC-1', goal: 'g', feasibility: 'feasible' }) as { error: string }).error, /summary/);
  assert.match((techRefinementOf({ ticketKey: 'ABC-1', goal: 'g', feasibility: 'feasible-with-prerequisites', summary: 's' }) as { error: string }).error, /prerequisites/);
  const t = techRefinementOf({ ticketKey: 'abc-1', goal: 'Shoppers check out as guests.', architecture: 'A new checkout service behind the gateway.', approach: 'checkout/ module, the repository pattern.', feasibility: 'feasible-with-prerequisites', summary: 'Buildable once the repo exists.', prerequisites: [{ kind: 'repository', what: 'Create the gateway repo', ownTicket: true }, { kind: 'bogus', what: 'Ramp up on Rust' }, { what: '' }], edgeCases: ['Empty cart', ' '], size: 'm', sizeWhy: 'two services' });
  assert.ok(!('error' in t));
  if ('error' in t) return;
  assert.equal(t.key, 'ABC-1');
  assert.deepEqual(t.prerequisites, [{ kind: 'repository', what: 'Create the gateway repo', ownTicket: true }, { kind: 'other', what: 'Ramp up on Rust' }]);
  const c = techRefinementComment(t);
  assert.match(c, /^Technical refinement by the developers \(J\.O\.B\.S\): Feasible once the prior work below is done\.\n\nGoal: Shoppers check out as guests\./);
  assert.match(c, /Architecture:\nA new checkout service behind the gateway\.\n\nCode structure:\ncheckout\/ module, the repository pattern\./);
  assert.match(c, /Prior work needed first:\n- Repository: Create the gateway repo \(proposed as a ticket of its own\)\n- Other: Ramp up on Rust/);
  assert.match(c, /Edge cases \(from the technical design\):\n- Empty cart$/m);
  assert.match(c, /Rough size: M \(two services\)$/);
  assert.doesNotMatch(c, /Blockers|Risks|Questions for the product owner/, 'empty sections are left out');
});

test('The technical refinement is ONE comment after the person\'s yes, and the ticket counts as refined; declined, nothing is written and nothing changes', async () => {
  const t = techRefinementOf({ ticketKey: 'ABC-1', goal: 'Guests can check out.', feasibility: 'feasible', summary: 'Straightforward.' });
  if ('error' in t) throw new Error(t.error);
  const no = rig({ approve: false });
  assert.equal((await no.refiner.postTechnicalRefinement(t)).status, 'declined');
  assert.equal(no.fake.writes().length, 0);
  assert.equal(no.store.get('ABC-1')?.markedRefined, undefined);
  const yes = rig();
  assert.deepEqual(await yes.refiner.postTechnicalRefinement(t), { status: 'written', key: 'ABC-1' });
  assert.equal(yes.asked[0]!.kind, 'backlog-comment');
  assert.match(yes.asked[0]!.detail ?? '', /Straightforward\./, 'the card shows the comment');
  assert.deepEqual(yes.fake.writes().map((w) => [w.op, w.args.key]), [['comment', 'ABC-1']]);
  assert.equal(yes.fake.writes()[0]!.args.text, techRefinementComment(t));
  assert.ok(yes.store.get('ABC-1')?.markedRefined, 'it left Needs refinement');
});

test('Posting the technical refinement takes the Refine by Devs label off under the same yes', async () => {
  const t = techRefinementOf({ ticketKey: 'ABC-1', goal: 'Guests can check out.', feasibility: 'feasible', summary: 'Straightforward.' });
  if ('error' in t) throw new Error(t.error);
  const r = rig({ refineLabel: 'refinement' });
  const out = await r.refiner.postTechnicalRefinement(t);
  assert.equal(out.status, 'written');
  assert.match((out as { note?: string }).note ?? '', /The refinement label is off/);
  assert.deepEqual(r.fake.writes().map((w) => w.op), ['comment', 'updateFields']);
  assert.deepEqual((r.fake.writes()[1]!.args as { change: unknown }).change, { update: { labels: [{ remove: 'refinement' }] } });
  assert.match(r.asked[0]!.detail ?? '', /the refinement label comes off/, 'the one card says so');
  assert.equal(r.asked.length, 1, 'one yes');
});
