// The in-depth review engine on `runner.session` (PR mode). The engine hands each pull request's KEPT worktree to the session port, computes the verdict
// from the per-criterion verdicts, ends at Needs you when the session stops, and removes every kept worktree whatever happened. Scripted ports; no real model.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeepReviews, type DeepReviewPorts, type PassResult, type SessionReviewOutcome } from './deepReview.js';
import type { IntegrationEvidence } from './integration.js';
import { DIFF as FIXTURE_DIFF, reader } from './inputFixture.js';
import { createPrSessionReviewer } from './prSession.js';
import type { SessionModelPort, SessionTurn } from '../runner/session.js';
import { ActionRecorder, MemoryRecordFile, type ActionLine } from '../runner/record.js';

const T = { timeout: 30_000 };
const NOW = Date.parse('2026-11-20T12:00:00Z');
const REPO = 'acme/shop';
const CRITERIA = ['ACC-1: Totals are returned in cents'];

const pass = (verdict: 'met' | 'not met', findings: PassResult['findings'] = []): PassResult => ({
  criteria: [{ acc: 'ACC-1', text: 'Totals are returned in cents', verdict, evidence: 'src/pricing.ts:5 multiplies by 100' }],
  findings,
  intent: { match: 'yes', summary: 'Does what the ticket says.' },
  edgeCases: ['an empty cart: zero'],
});

interface Rig {
  deep: DeepReviews;
  disposed: number[];
  integrationCalls: { keep?: boolean }[];
  asked: string[];
  held: { number: number; proposed: { verdict: string; why: string } }[];
  sessions: number[];
  plans: (string | undefined)[];
}

function rig(opts: { session?: (n: number) => SessionReviewOutcome | Error; withSession?: boolean; failSecond?: boolean; ownership?: 'own' | 'foreign'; prs?: number[]; plan?: DeepReviewPorts['plan'] } = {}): Rig {
  const disposed: number[] = [];
  const integrationCalls: { keep?: boolean }[] = [];
  const asked: string[] = [];
  const held: Rig['held'] = [];
  const sessions: number[] = [];
  const plans: (string | undefined)[] = [];
  const withSession = opts.withSession ?? true;
  const ports: DeepReviewPorts = {
    ticket: async () => ({ title: 'Totals in cents', description: 'Return totals in cents.' }),
    criteria: async () => CRITERIA,
    research: async () => '',
    siblings: async () => [],
    diff: async () => FIXTURE_DIFF,
    integration: async (pr) => {
      integrationCalls.push({ ...(pr.keep !== undefined ? { keep: pr.keep } : {}) });
      if (opts.failSecond && pr.number === 2) throw new Error('git fetch failed');
      const ev: IntegrationEvidence = { checkoutRoots: ['acme/shop at abc1234'], checkoutFiles: [{ path: 'src/pricing.ts', content: 'x' }], integration: [], summary: '1 file(s)', ownership: opts.ownership ?? 'own' };
      if (pr.keep) ev.kept = { root: `/tmp/wt-${pr.number}`, sha: 'a'.repeat(40), reader: reader(), dispose: async () => void disposed.push(pr.number) };
      return ev;
    },
    ask: async (prompt) => (asked.push(prompt), JSON.stringify({ criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'src/pricing.ts:5 ok' }], findings: [], intent: { match: 'yes', summary: 's' }, edgeCases: [] })),
    hold: async (d) => void held.push({ number: d.number, proposed: d.proposed }),
    ...(withSession
      ? {
          sessionReview: async (x) => {
            sessions.push(x.pr.number);
            plans.push(x.plan);
            const r = opts.session ? opts.session(x.pr.number) : { ok: true as const, pass: pass('met'), floorRead: ['caller: src/cart.ts (around line 3)', 'callee: src/discount.ts (applyDiscount, level 1)'] };
            if (r instanceof Error) throw r;
            return r;
          },
        }
      : {}),
    ...(opts.plan ? { plan: opts.plan } : {}),
    trace: () => undefined,
    now: () => NOW,
  };
  return { deep: new DeepReviews(ports), disposed, integrationCalls, asked, held, sessions, plans };
}

const prs = (...n: number[]) => n.map((number) => ({ repo: REPO, number }));

test('M3: with a session port the PR is read by the session (no one-shot ask), the worktree is KEPT for it and removed after', T, async () => {
  const r = rig();
  r.deep.start('ABC-1', prs(1));
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'done');
  assert.deepEqual(r.integrationCalls, [{ keep: true }]);
  assert.deepEqual(r.sessions, [1]);
  assert.equal(r.asked.length, 0, 'the one-shot model pass did not run');
  assert.deepEqual(r.disposed, [1], 'removed once, after the session');
  assert.deepEqual(s.reviews[0]!.floorRead, ['caller: src/cart.ts (around line 3)', 'callee: src/discount.ts (applyDiscount, level 1)']);
  assert.equal(r.held[0]!.proposed.verdict, 'approve');
});

test('M3: the verdict held for the Verdict card is computed: an unmet criterion or a blocking finding means changes are requested', T, async () => {
  const unmet = rig({ session: () => ({ ok: true, pass: pass('not met'), floorRead: [] }) });
  unmet.deep.start('ABC-1', prs(1));
  await unmet.deep.wait('ABC-1');
  assert.equal(unmet.held[0]!.proposed.verdict, 'request-changes');
  const blocking = rig({ session: () => ({ ok: true, pass: pass('met', [{ severity: 'blocking', file: 'src/cart.ts', line: 4, problem: 'broken caller', impact: '', fix: '' }]), floorRead: [] }) });
  blocking.deep.start('ABC-1', prs(1));
  await blocking.deep.wait('ABC-1');
  assert.equal(blocking.held[0]!.proposed.verdict, 'request-changes');
});

test('M3: a session that stops (limit, kill switch, refusal) ends the review at Needs you with the reason; nothing is held or posted; the worktree is removed', T, async () => {
  const r = rig({ session: () => ({ ok: false, reason: '45 tool calls used', outcome: 'stopped: maxToolCalls' }) });
  r.deep.start('ABC-1', prs(1));
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'stopped');
  assert.match(s.reason ?? '', /read-only review of .*#1 stopped: 45 tool calls used/);
  assert.equal(r.held.length, 0, 'no verdict, so nothing to approve');
  assert.deepEqual(r.disposed, [1]);
  assert.ok(!s.reviews.some((x) => x.proposed));
});

test('M3: a session port that throws also stops the review, and the worktree is removed', T, async () => {
  const r = rig({ session: () => new Error('the model services are not up yet') });
  r.deep.start('ABC-1', prs(1));
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'stopped');
  assert.match(s.reason ?? '', /the model services are not up yet/);
  assert.deepEqual(r.disposed, [1]);
  assert.equal(r.held.length, 0);
});

test('M3: when step 1 fails on a later pull request, the worktrees already kept are removed', T, async () => {
  const r = rig({ failSecond: true });
  r.deep.start('ABC-1', prs(1, 2));
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'stopped');
  assert.deepEqual(r.disposed, [1]);
  assert.equal(r.sessions.length, 0);
});

test('M3: without a session port the one-shot passes run as before and no worktree is asked to be kept', T, async () => {
  const r = rig({ withSession: false });
  r.deep.start('ABC-1', prs(1));
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'done');
  assert.deepEqual(r.integrationCalls, [{}], 'keep is not asked for');
  assert.ok(r.asked.length >= 1);
});

// ---- end to end: the engine, the real session factory, a scripted model -----------------------------------------------------------------------------------------

function scripted(turns: SessionTurn[]): { model: SessionModelPort; first: () => string; tools: () => string[] } {
  const seen: { text: string; tools: string[] }[] = [];
  let i = 0;
  return {
    model: {
      send: async (req) => {
        seen.push({ text: req.transcript[0]!.text, tools: req.tools.map((t) => t.name) });
        return turns[Math.min(i++, turns.length - 1)]!;
      },
    },
    first: () => seen[0]!.text,
    tools: () => seen[0]!.tools,
  };
}

function e2e(ownership: 'own' | 'foreign', turns: SessionTurn[]) {
  const file = new MemoryRecordFile();
  const rec = new ActionRecorder(file, 'store/run-1', 'run-1', 'review', () => new Date('2026-11-20T10:00:00Z'));
  const model = scripted(turns);
  const disposed: number[] = [];
  const held: { proposed: { verdict: string } }[] = [];
  const ports: DeepReviewPorts = {
    ticket: async () => ({ title: 'Totals in cents', description: 'Return totals in cents.' }),
    criteria: async () => CRITERIA,
    diff: async () => FIXTURE_DIFF,
    integration: async (pr) => ({
      checkoutRoots: ['x'],
      checkoutFiles: [],
      integration: [],
      summary: 's',
      ownership,
      ciText: 'build: FAILURE',
      ...(pr.keep ? { kept: { root: '/tmp/wt', sha: 'a'.repeat(40), reader: reader(), dispose: async () => void disposed.push(1), runChecks: async () => ({ ok: true, ran: [], summary: [], skipped: [], text: '' }) } } : {}),
    }),
    ask: async () => {
      throw new Error('the one-shot pass must not run');
    },
    hold: async (d) => void held.push(d),
    sessionReview: createPrSessionReviewer({ model: async () => model.model, instructions: async () => 'PR MODE INSTRUCTIONS', scan: async () => false, recorder: () => rec, trace: () => undefined }),
    trace: () => undefined,
    now: () => NOW,
  };
  return { deep: new DeepReviews(ports), model, lines: () => (file.files.get(rec.path) ?? []).map((l) => JSON.parse(l) as ActionLine), disposed, held };
}

const submit = (input: unknown): SessionTurn => ({ toolCalls: [{ callId: 's', name: 'jobs_submit', input }] });
const GOOD = { criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'src/pricing.ts:5 multiplies by 100' }], findings: [{ file: 'src/cart.ts', line: 4, severity: 'blocking', text: 'the caller still adds dollars to cents' }] };

test('M3 end to end: the session\'s first message holds the planted caller and nested-callee regressions, the finding lands in the held review, the verdict is changes requested', T, async () => {
  const x = e2e('own', [submit(GOOD)]);
  x.deep.start('ABC-1', prs(1));
  const s = (await x.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'done', s.reason);
  assert.match(x.model.first(), /PR MODE INSTRUCTIONS/);
  assert.match(x.model.first(), /CALLER_REGRESSION/);
  assert.match(x.model.first(), /NESTED_CALLEE_REGRESSION/);
  assert.ok(x.model.tools().includes('jobs_runChecks'), 'an own PR may run its checks');
  assert.equal(x.held[0]!.proposed.verdict, 'request-changes');
  assert.match(s.reviews[0]!.body ?? '', /src\/cart\.ts:4.*caller still adds dollars/);
  assert.ok(x.lines().some((l) => l.tool === 'floor'), 'the floor is listed as read in the record');
  assert.deepEqual(x.disposed, [1]);
});

test('M3 end to end: on someone else\'s PR the session has no jobs_runChecks and reads the CI results; a forced call is refused and recorded', T, async () => {
  const x = e2e('foreign', [{ toolCalls: [{ callId: 'c', name: 'jobs_runChecks', input: {} }] }, submit(GOOD)]);
  x.deep.start('ABC-1', prs(1));
  const s = (await x.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'done', s.reason);
  assert.ok(!x.model.tools().includes('jobs_runChecks'));
  assert.match(x.model.first(), /GitHub CI[\s\S]*build: FAILURE/);
  const refused = x.lines().find((l) => l.tool === 'jobs_runChecks');
  assert.equal(refused?.outcome, 'refused');
});

test('M3 end to end: a model that never submits ends the review at Needs you, never as an approve', T, async () => {
  const x = e2e('own', [{ toolCalls: [{ callId: 'r', name: 'jobs_readFile', input: { path: 'src/cart.ts' } }] }]);
  x.deep.start('ABC-1', prs(1));
  const s = (await x.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'stopped');
  assert.match(s.reason ?? '', /stopped/);
  assert.equal(x.held.length, 0);
  assert.deepEqual(x.disposed, [1]);
});

test('B8a M3: the plan port is asked WITH the pull request, so a foreign pull request can be given no plan; the plan it returns reaches the session', T, async () => {
  const asked: { key: string; pr: number | undefined }[] = [];
  const r = rig({ plan: async (key, pr) => (asked.push({ key, pr: pr?.number }), pr?.number === 2 ? undefined : 'THE APPROVED PLAN') });
  r.deep.start('ABC-1', prs(1, 2));
  await r.deep.wait('ABC-1');
  assert.deepEqual(asked, [{ key: 'ABC-1', pr: 1 }, { key: 'ABC-1', pr: 2 }]);
  assert.deepEqual(r.plans, ['THE APPROVED PLAN', undefined]);
});
