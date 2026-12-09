// + M3: PR mode as a read-only `runner.session`. The hardline `no-foreign-code-exec` (a foreign pull request's session never gets `run.checks`), the
// code-built call graph as the floor of the first message, the verification of cited files and lines, and the verdict COMPUTED in code from the per-criterion
// verdicts. A SCRIPTED model port stands in for the model everywhere: no real model is ever called.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { hardlineById, hardlines } from '../hardlines/index.js';
import { toolsFor } from '../contract/resolver.js';
import { ActionRecorder, MemoryRecordFile, type ActionLine } from '../runner/record.js';
import type { SessionModelPort, SessionTurn } from '../runner/session.js';
import { DIFF, reader } from './inputFixture.js';
import { PR_MODE_HEADING, prModeInstructions, prOwnership, prReviewCapabilities, reviewPrSession, type PrSessionRequest } from './prSession.js';

const T = { timeout: 30_000 };

afterEach(() => hardlines.reset());

const GOOD = {
  criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'src/pricing.ts:5 total multiplies by 100' }],
  findings: [{ file: 'src/cart.ts', line: 4, severity: 'minor', text: 'the caller adds 0.5 to a value in cents' }],
};

function recorder(): { rec: ActionRecorder; lines: () => ActionLine[] } {
  const file = new MemoryRecordFile();
  const rec = new ActionRecorder(file, 'store/run-1', 'run-1', 'review', () => new Date('2026-11-20T10:00:00Z'));
  return { rec, lines: () => (file.files.get(rec.path) ?? []).map((l) => JSON.parse(l) as ActionLine) };
}

function script(turns: SessionTurn[]): { model: SessionModelPort; requests: { transcript: string[]; tools: string[] }[] } {
  const requests: { transcript: string[]; tools: string[] }[] = [];
  let i = 0;
  return {
    requests,
    model: {
      send: async (req) => {
        requests.push({ transcript: req.transcript.map((t) => t.text), tools: req.tools.map((t) => t.name) });
        return turns[Math.min(i++, turns.length - 1)]!;
      },
    },
  };
}
const submit = (input: unknown, id = 's'): SessionTurn => ({ toolCalls: [{ callId: id, name: 'jobs_submit', input }] });
const calling = (name: string, input: unknown = {}, id = 'c'): SessionTurn => ({ toolCalls: [{ callId: id, name, input }] });

const request = (over: Partial<PrSessionRequest> = {}): PrSessionRequest => ({
  key: 'ABC-1',
  pr: { repo: 'acme/shop', number: 7 },
  ticket: { title: 'Totals in cents', description: 'Return totals in cents.' },
  criteria: ['ACC-1: Totals are returned in cents'],
  plan: 'PLAN: change total to cents',
  research: '',
  diff: DIFF,
  reader: reader(),
  ownership: 'own',
  ...over,
});

const ports = (model: SessionModelPort, rec?: ActionRecorder, extra: Record<string, unknown> = {}) => ({ model, scan: async () => false, instructions: 'INSTRUCTIONS FROM THE AGENT FILE', ...(rec ? { record: rec } : {}), ...extra });

// ---- M2: the hardline -----------------------------------------------------------------------------------------------------------------------------

test('M2: ownership is the person\'s own PR, a J.O.B.S-delivered one (the marker), or foreign; no proof means foreign', T, () => {
  assert.equal(prOwnership({ author: 'user', me: 'user' }), 'own');
  assert.equal(prOwnership({ author: 'alice', me: 'user', body: 'Done.\n\n---\nWritten by J.O.B.S — run r-12' }), 'jobs');
  assert.equal(prOwnership({ author: 'alice', me: 'user', body: 'Please look' }), 'foreign');
  assert.equal(prOwnership({ author: 'alice', me: '' }), 'foreign', 'unknown viewer');
  assert.equal(prOwnership({ author: '', me: '' }), 'foreign', 'unknown author');
  assert.equal(prOwnership({ author: 'alice', me: 'user', body: 'mentions Written by J.O.B.S in passing' }), 'foreign', 'the marker is the exact line, not a mention');
});

test('M2: a foreign pull request\'s session tool set has no jobs_runChecks; own and J.O.B.S ones have it', T, () => {
  const names = (o: 'own' | 'jobs' | 'foreign'): string[] => toolsFor(prReviewCapabilities(o)).map((e) => e.id);
  assert.ok(!prReviewCapabilities('foreign').includes('run.checks'));
  assert.ok(!names('foreign').includes('jobs_runChecks'));
  assert.ok(names('own').includes('jobs_runChecks'));
  assert.ok(names('jobs').includes('jobs_runChecks'));
  for (const o of ['own', 'jobs', 'foreign'] as const) {
    for (const n of ['jobs_readFile', 'jobs_searchWorktree', 'jobs_callgraph', 'jobs_readTicket', 'jobs_readResearch', 'jobs_submit']) assert.ok(names(o).includes(n), `${o} has ${n}`);
    assert.ok(!names(o).includes('jobs_editFile'), 'a review session never edits');
  }
});

test('M2: on a foreign PR a forced call to jobs_runChecks is refused, recorded, and the checks never run', T, async () => {
  const r = recorder();
  const s = script([calling('jobs_runChecks'), submit(GOOD)]);
  let ran = 0;
  const out = await reviewPrSession(request({ ownership: 'foreign', runChecks: async () => (ran++, { ok: true, ran: [], summary: [], skipped: [], text: '' }) }), ports(s.model, r.rec));
  assert.equal(out.ok, true);
  assert.equal(ran, 0, "someone else's code was not run");
  assert.ok(!s.requests[0]!.tools.includes('jobs_runChecks'), 'it was not even offered');
  const line = r.lines().find((l) => l.tool === 'jobs_runChecks');
  assert.equal(line?.outcome, 'refused');
  assert.match(line?.result ?? '', /not a tool this session was given/);
});

test('M2: an own PR and a J.O.B.S PR may run the configured checks through the session', T, async () => {
  for (const ownership of ['own', 'jobs'] as const) {
    let ran = 0;
    const s = script([calling('jobs_runChecks'), submit(GOOD)]);
    const out = await reviewPrSession(request({ ownership, runChecks: async () => (ran++, { ok: true, ran: ['npm test'], summary: ['test `npm test`: passed'], skipped: [], text: 'ok' }) }), ports(s.model));
    assert.equal(out.ok, true, ownership);
    assert.equal(ran, 1, ownership);
    assert.ok(s.requests[0]!.tools.includes('jobs_runChecks'));
  }
});

test('M2: Warn lists the rule: the foreign session gets run.checks, an amber line is counted (Enforce by default)', T, async () => {
  const lines: string[] = [];
  hardlines.configure({ warn: () => ['no-foreign-code-exec'], trace: (l) => lines.push(l) });
  assert.ok(prReviewCapabilities('foreign').includes('run.checks'));
  assert.equal(hardlines.warnCounts().get('no-foreign-code-exec'), 1);
  assert.match(lines[0]!, /AMBER no-foreign-code-exec/);
  hardlines.reset();
  assert.ok(!prReviewCapabilities('foreign').includes('run.checks'), 'back to Enforce');
});

test('M2: the rule is registered (Enforce by default) with its enforcement site, and is listed in the warn setting', T, () => {
  const h = hardlineById('no-foreign-code-exec');
  assert.equal(h?.kind, 'rule');
  assert.equal(h?.mode, 'enforce');
  assert.ok(h!.sites.some((s) => s.file === 'review/prSession.ts'));
  assert.ok(h!.sites.some((s) => s.file === 'review/integration.ts'));
});

test('M2: a foreign review sees the GitHub CI results in the first message instead of running the checks', T, async () => {
  const s = script([submit(GOOD)]);
  await reviewPrSession(request({ ownership: 'foreign', ci: 'build: FAILURE\nlint: SUCCESS' }), ports(s.model));
  assert.match(s.requests[0]!.transcript[0]!, /GitHub CI[\s\S]*build: FAILURE/);
});

// ---- M3: the session ------------------------------------------------------------------------------------------------------------------------------

test('M3 floor: the planted caller and nested-callee regressions are in the session\'s FIRST message, with the criteria and the plan', T, async () => {
  const s = script([submit(GOOD)]);
  await reviewPrSession(request(), ports(s.model));
  const first = s.requests[0]!.transcript[0]!;
  assert.match(first, /INSTRUCTIONS FROM THE AGENT FILE/);
  assert.match(first, /CALLER_REGRESSION/);
  assert.match(first, /NESTED_CALLEE_REGRESSION/);
  assert.match(first, /Totals are returned in cents/);
  assert.match(first, /PLAN: change total to cents/);
});

test('M3: tools come from the contract\'s capabilities (read tools and submit), never an editing tool', T, async () => {
  const s = script([submit(GOOD)]);
  await reviewPrSession(request(), ports(s.model));
  assert.deepEqual([...s.requests[0]!.tools].sort(), ['jobs_callgraph', 'jobs_readFile', 'jobs_readResearch', 'jobs_readTicket', 'jobs_runChecks', 'jobs_searchWorktree', 'jobs_submit']);
});

test('M3: a cited file that is not in the worktree, or a line past its end, refuses the submission; the corrected one is used', T, async () => {
  const r = recorder();
  const ghost = { ...GOOD, criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'src/ghost.ts:9 does it' }] };
  const far = { ...GOOD, findings: [{ file: 'src/cart.ts', line: 400, severity: 'minor', text: 'beyond the end' }] };
  const s = script([submit(ghost, 's1'), submit(far, 's2'), submit(GOOD, 's3')]);
  const out = await reviewPrSession(request(), ports(s.model, r.rec));
  assert.equal(out.ok, true);
  const refusals = r.lines().filter((l) => l.tool === 'jobs_submit' && l.outcome === 'refused');
  assert.equal(refusals.length, 2);
  assert.match(refusals[0]!.result ?? '', /src\/ghost\.ts is not in the worktree/);
  assert.match(refusals[1]!.result ?? '', /src\/cart\.ts has \d+ lines, so line 400/);
  assert.ok(s.requests[1]!.transcript.some((t) => /src\/ghost\.ts is not in the worktree/.test(t)), 'the model was told why');
  if (out.ok) assert.equal(out.pass.criteria[0]!.verdict, 'met');
});

test('M3: the verdict is computed in code: an unmet criterion makes approve impossible, even when the model submits "approve"', T, async () => {
  const unmet = { verdict: 'approve', criteria: [{ acc: 'ACC-1', verdict: 'not met', evidence: 'src/pricing.ts:5 still wrong' }], findings: [] };
  const out = await reviewPrSession(request(), ports(script([submit(unmet)]).model));
  assert.ok(out.ok);
  if (out.ok) {
    assert.equal(out.proposed.verdict, 'request-changes');
    assert.match(out.proposed.why, /1 of 1 criteria not met/);
  }
  const unclear = await reviewPrSession(request(), ports(script([submit({ criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'looks fine' }], findings: [] })]).model));
  assert.ok(unclear.ok);
  // Met without evidence is unclear: listed to verify by hand, not a reason to request changes
  if (unclear.ok) assert.equal(unclear.proposed.verdict, 'approve', 'met without evidence is unclear, to verify by hand');
  const blocking = await reviewPrSession(request(), ports(script([submit({ ...GOOD, findings: [{ file: 'src/cart.ts', line: 4, severity: 'blocking', text: 'broken caller' }] })]).model));
  assert.ok(blocking.ok);
  if (blocking.ok) assert.equal(blocking.proposed.verdict, 'request-changes');
  const clean = await reviewPrSession(request(), ports(script([submit({ ...GOOD, findings: [] })]).model));
  assert.ok(clean.ok);
  if (clean.ok) assert.equal(clean.proposed.verdict, 'approve');
});

test('M3: findings are {file, line, severity, text} and map onto the review\'s findings', T, async () => {
  const out = await reviewPrSession(request(), ports(script([submit({ ...GOOD, findings: [{ file: 'src/discount.ts', line: 5, severity: 'blocking', text: 'digits ignored' }] })]).model));
  assert.ok(out.ok);
  if (out.ok) assert.deepEqual(out.pass.findings.map((f) => [f.file, f.line, f.severity, f.problem]), [['src/discount.ts', 5, 'blocking', 'digits ignored']]);
});

test('M3: the floor\'s callers and callees are listed as read in the record', T, async () => {
  const r = recorder();
  const out = await reviewPrSession(request(), ports(script([submit(GOOD)]).model, r.rec));
  const floor = r.lines().find((l) => l.tool === 'floor');
  assert.ok(floor, 'a floor line is in the record');
  assert.match(floor!.result ?? '', /callers: .*src\/cart\.ts/);
  assert.match(floor!.result ?? '', /callees: .*src\/discount\.ts/);
  assert.ok(out.ok);
  if (out.ok) {
    assert.ok(out.floorRead.some((f) => f.startsWith('caller: src/cart.ts')));
    assert.ok(out.floorRead.some((f) => f.startsWith('callee: src/discount.ts')));
  }
});

test('M3: a session limit stops the review as a stop with its reason, never as an approve', T, async () => {
  const forever = script([calling('jobs_readFile', { path: 'src/cart.ts' })]);
  const out = await reviewPrSession(request(), ports(forever.model));
  assert.equal(out.ok, false);
  if (!out.ok) assert.match(out.reason, /stopped: (maxTurns|maxToolCalls)|without a submission|tool calls used/);
  assert.equal((out as { proposed?: unknown }).proposed, undefined, 'no verdict at all');
});

test('M3: the kill switch stops the session; a probable secret in the input sends nothing', T, async () => {
  const s = script([submit(GOOD)]);
  const killed = await reviewPrSession(request(), ports(s.model, undefined, { killed: () => 'the kill switch is engaged' }));
  assert.equal(killed.ok, false);
  assert.equal(s.requests.length, 0);
  const secret = await reviewPrSession(request(), ports(s.model, undefined, { scan: async () => true }));
  assert.equal(secret.ok, false);
  assert.equal(s.requests.length, 0);
});

test('M3: the instructions are the Review agent file\'s PR section; the section exists and is read-only', T, () => {
  const agent = readFileSync(join(__dirname, '..', '..', 'agents', 'jobs-review.agent.md'), 'utf8');
  const text = prModeInstructions(agent);
  assert.ok(text && text.length > 200, 'the section is there');
  assert.match(text!, /jobs_submit/);
  assert.match(text!, /never run|do not run/i);
  assert.equal(prModeInstructions('# no sections here'), undefined);
  assert.ok(agent.includes(PR_MODE_HEADING));
});
