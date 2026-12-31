// + M3: the Developer slot (one runner.call) and the widened re-call (an input-completeness retry only).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CreditCapError } from '../../budget/credits.js';
import { ActionRecorder } from '../../runner/record.js';
import { createDeveloper, developerPrompt, enrichToolset, fitToCap, parseDeveloperAnswer, type DeveloperAsk, type DeveloperInput, type DeveloperRequest } from './developer.js';
import { effectiveSubPlan, planForTest } from './devTestKit.js';

const FILE = { path: 'src/a.ts', content: 'export const a = 1;\n' };
const answer = (o: Record<string, unknown> = {}): string => JSON.stringify({ summary: 's', plan: ['p'], edits: [{ path: 'src/a.ts', content: 'export const a = 2;\n' }], actions: [], missingContext: [], ...o });

function rig(texts: string[], over: Partial<DeveloperAsk> = {}) {
  const prompts: string[] = [];
  const metas: { role: string; slot: string; model?: string }[] = [];
  const lines: string[] = [];
  const dev = createDeveloper({
    ask: async (prompt, meta) => {
      prompts.push(prompt);
      metas.push(meta);
      const text = texts[Math.min(prompts.length - 1, texts.length - 1)]!;
      return { text, model: 'm1' };
    },
    scan: async () => false,
    ...over,
  });
  void lines;
  return { dev, prompts, metas };
}

const input = (o: Partial<DeveloperInput> = {}): DeveloperInput => ({ task: 'ABC-1: do it', files: [FILE], criteria: ['It works.'], items: [{ id: 'i1', files: [{ path: 'src/a.ts' }], criterion: 1 }], ...o });
const req = (o: Partial<DeveloperRequest> = {}): DeveloperRequest => ({ key: 'ABC-1', input: input(), exists: async () => false, ...o });

// ---- M1: the slot ---------------------------------------------------------------------------------------------------------------------------

test('M1: the prompt carries the items, files and criteria, and the schemas of the sub-plan toolset ONLY', () => {
  const sub = effectiveSubPlan(planForTest(['aws.write']));
  const lookup = (id: string) => (id === 'jobs_awsWrite' ? { description: 'One AWS change.', inputSchema: { type: 'object', properties: { args: { type: 'array' } } } } : undefined);
  const p = developerPrompt(input({ toolset: enrichToolset(sub.toolset, lookup) }));
  assert.match(p, /- i1 \(criterion 1\): src\/a\.ts/);
  assert.match(p, /### src\/a\.ts/);
  assert.match(p, /1\. It works\./);
  assert.match(p, /- jobs_awsWrite/);
  assert.match(p, /input schema: .*"args"/);
  assert.doesNotMatch(p, /jobs_itsmComment/, 'a tool outside the toolset is never described');
  assert.doesNotMatch(p, /jobs_submit/, 'the session finishing tool is not an action');
  const none = developerPrompt(input({ toolset: effectiveSubPlan(planForTest([])).toolset }));
  assert.match(none, /\(no tools: return an empty actions list\)/);
  assert.doesNotMatch(none, /jobs_awsWrite/);
});

test('M1: instructions come from the Developer agent file, the person pick (the sub-plan agent) overrides it, and the model is the sub-plan model or Default', async () => {
  const seen: (string | undefined)[] = [];
  const r = rig([answer()], { instructions: async (agent) => (seen.push(agent), agent && agent !== 'Default' ? 'PICKED AGENT FILE' : 'DEVELOPER AGENT FILE') });
  assert.equal((await r.dev.propose(req({ agent: 'Default', model: 'Default' }))).status, 'proposed');
  assert.match(r.prompts[0]!, /^DEVELOPER AGENT FILE\n\n/);
  assert.equal(r.metas[0]!.model, undefined, 'Default: no model named');
  assert.equal(r.metas[0]!.role, 'development');
  await r.dev.propose(req({ agent: 'my-dev', model: 'Claude Sonnet 5.5' }));
  assert.match(r.prompts[1]!, /^PICKED AGENT FILE\n\n/);
  assert.equal(r.metas[1]!.model, 'Claude Sonnet 5.5');
  assert.deepEqual(seen, ['Default', 'my-dev']);
});

test('M1: the answer is edits (today\'s schema) plus actions, and a delete edit parses', () => {
  const ok = parseDeveloperAnswer(answer({ edits: [{ path: 'a.ts', content: 'x', repo: 'api' }, { path: 'old.ts', delete: true }], actions: [{ tool: 'jobs_awsWrite', operation: 'ecs:CreateService', args: { args: ['ecs', 'create-service'] }, createRef: 0 }] }));
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.deepEqual(ok.value.edits, [{ path: 'a.ts', repo: 'api', content: 'x' }, { path: 'old.ts', delete: true }]);
    assert.equal(ok.value.actions[0]!.createRef, 0);
  }
});

test('M1: a malformed answer is refused whole, never partly used (each malformation, and nothing is returned)', async () => {
  const bad: Record<string, unknown>[] = [
    { edits: 'no' },
    { edits: [{ path: 'a.ts' }] },
    { edits: [{ path: 'a.ts', content: 'x', delete: true }] },
    { edits: [{ path: '../evil.txt', content: 'x' }] },
    { edits: [{ path: '.git/config', content: 'x' }] },
    { edits: [{ path: '/etc/x', content: 'x' }] },
    { edits: [{ path: 'a.ts', content: 'x' }, { path: 'a.ts', content: 'y' }] },
    { edits: Array.from({ length: 13 }, (_, i) => ({ path: `f${i}.ts`, content: 'x' })) },
    { actions: [{ tool: 'jobs_awsWrite', args: {} }] },
    { actions: [{ tool: 'jobs_awsWrite', args: 'x', createRef: 0 }] },
    { actions: 'x' },
    { missingContext: 'x' },
  ];
  for (const b of bad) assert.equal(parseDeveloperAnswer(answer(b)).ok, false, JSON.stringify(b).slice(0, 80));
  assert.equal(parseDeveloperAnswer('I changed the file.').ok, false);
  // a GOOD edit next to a bad one: the whole answer is refused
  const r = rig([answer({ edits: [{ path: 'src/a.ts', content: 'ok' }, { path: '../x', content: 'bad' }] })]);
  const out = await r.dev.propose(req());
  assert.equal(out.status, 'unreadable');
  assert.ok(!('answer' in out), 'no part of it is returned');
});

test('M1: kill switch, a probable secret and a failing ask send or use nothing; every call lands in the action record', async () => {
  const sent: string[] = [];
  const lines: string[] = [];
  const rec = new ActionRecorder({ append: async (_p: string, l: string) => void lines.push(l) } as never, '/run', 'ABC-1', 'development');
  const r1 = rig([answer()], { killed: () => 'kill switch engaged', ask: async (p) => (sent.push(p), { text: answer() }) });
  assert.equal((await r1.dev.propose(req())).status, 'refused');
  assert.equal(sent.length, 0);
  const r2 = rig([answer()], { scan: async () => true });
  assert.equal((await r2.dev.propose(req())).status, 'blocked');
  assert.equal(r2.prompts.length, 0);
  const r3 = rig([answer()], { ask: async () => { throw new Error('boom'); } });
  assert.equal((await r3.dev.propose(req())).status, 'model_unavailable');
  const r4 = rig([answer()], { record: () => rec });
  await r4.dev.propose(req());
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /"action":"development"/);
});

test('M1: empty edits and actions is no_edits, with the writer\'s own summary', async () => {
  const r = rig([answer({ edits: [], summary: 'already done' })]);
  const out = await r.dev.propose(req());
  assert.equal(out.status, 'no_edits');
});

// ---- M3: the widened re-call -----------------------------------------------------------------------------------------------------------------

const MORE = { files: [{ path: 'src/b.ts', content: 'export const b = 1;\n' }], graph: [{ title: 'Callers', text: 'b()' }] };

test('M3 trigger 1: the model reports missing context: ONE re-call with the widened context, its output is the one used', async () => {
  const r = rig([answer({ missingContext: ['the caller src/b.ts'] }), answer({ summary: 'second' })]);
  let widenCalls = 0;
  const out = await r.dev.propose(req({ exists: async (p) => p === 'src/b.ts', widen: async (w) => (widenCalls++, assert.ok(w.files.includes('src/b.ts')), assert.match(w.diff, /\+export const a = 2/), MORE) }));
  assert.equal(r.prompts.length, 2);
  assert.equal(widenCalls, 1);
  assert.match(r.prompts[1]!, /## More context/);
  assert.match(r.prompts[1]!, /### src\/b\.ts/);
  assert.match(r.prompts[1]!, /Callers:/);
  assert.doesNotMatch(r.prompts[0]!, /More context \(/);
  assert.ok(out.status === 'proposed' && out.widened && out.answer.summary === 'second');
});

test('M3 trigger 2: the edits touch an existing file the model was not given: ONE re-call; a NEW file is not a trigger', async () => {
  const r = rig([answer({ edits: [{ path: 'src/other.ts', content: 'x' }] }), answer()]);
  const out = await r.dev.propose(req({ exists: async (p) => p === 'src/other.ts', widen: async () => MORE }));
  assert.equal(r.prompts.length, 2);
  assert.ok(out.status === 'proposed');
  const fresh = rig([answer({ edits: [{ path: 'src/new.ts', content: 'x' }] })]);
  await fresh.dev.propose(req({ exists: async () => false, widen: async () => MORE }));
  assert.equal(fresh.prompts.length, 1, 'a new file was never "not given"');
  const del = rig([answer({ edits: [{ path: 'src/gone.ts', delete: true }] }), answer()]);
  await del.dev.propose(req({ exists: async (p) => p === 'src/gone.ts', widen: async () => MORE }));
  assert.equal(del.prompts.length, 2, 'deleting a file it was not given is also a trigger');
});

test('M3: never twice. A second answer that still lacks context is not re-called; one that still edits an ungiven file is refused whole', async () => {
  const lacking = rig([answer({ missingContext: ['x'] }), answer({ missingContext: ['still x'] })]);
  const out = await lacking.dev.propose(req({ widen: async () => MORE }));
  assert.equal(lacking.prompts.length, 2, 'exactly one re-call');
  assert.equal(out.status, 'proposed');
  const blind = rig([answer({ edits: [{ path: 'src/other.ts', content: 'x' }] })]);
  const out2 = await blind.dev.propose(req({ exists: async (p) => p === 'src/other.ts', widen: async () => MORE }));
  assert.equal(blind.prompts.length, 2, 'one re-call, then no third');
  assert.equal(out2.status, 'refused');
  assert.match(out2.status === 'refused' ? out2.message : '', /still edits src\/other\.ts/);
});

test('M3: a complete answer never re-calls, a malformed answer is asked again ONCE, and a check failure in the task never re-calls', async () => {
  const done = rig([answer()]);
  await done.dev.propose(req({ widen: async () => MORE }));
  assert.equal(done.prompts.length, 1);
  const bad = rig(['nope', 'still nope']);
  assert.equal((await bad.dev.propose(req({ widen: async () => MORE }))).status, 'unreadable');
  assert.equal(bad.prompts.length, 2, 'a malformed answer is asked again once, then refused');
  assert.match(bad.prompts[1]!, /could not be read: answer again with ONLY the one JSON object/);
  const repaired = rig(['nope', answer()]);
  assert.equal((await repaired.dev.propose(req())).status, 'proposed', 'the repaired answer is used');
  const failing = rig([answer()]);
  await failing.dev.propose(req({ input: input({ task: 'ABC-1: Checks failed: lint error in src/a.ts line 3\nValidation failed. Tests failed: 2' }), widen: async () => MORE }));
  assert.equal(failing.prompts.length, 1, 'a Validation, Tests or Checks failure is Self-Review\'s loop, never this retry');
  assert.doesNotMatch(readFileSync(join(__dirname, 'developer.ts'), 'utf8').replace(/\/\/.*$/gm, ''), /validation|checks failed|tests failed/i);
});

test('M3: without a widen port, or when it gives nothing, the first answer stands (no second call)', async () => {
  const a = rig([answer({ missingContext: ['x'] })]);
  assert.equal((await a.dev.propose(req())).status, 'proposed');
  assert.equal(a.prompts.length, 1);
  const b = rig([answer({ missingContext: ['x'] })]);
  assert.equal((await b.dev.propose(req({ widen: async () => undefined }))).status, 'proposed');
  assert.equal(b.prompts.length, 1);
});

// ---- 2.5.0 B8d D4 (B8c ruling 5): the guards the Rust propose path had are kept by the TS proposer ----------------------------------------------

const recorder = (lines: string[]) => new ActionRecorder({ append: async (_p: string, l: string) => void lines.push(l) } as never, '/run', 'ABC-1', 'development');

test('D4 guard 1: the input size cap (jobs.context.maxChars) is enforced in developer.ts: an oversize prompt sends nothing, is refused, and lands in the record', async () => {
  const lines: string[] = [];
  const sent: string[] = [];
  const big = { path: 'src/big.ts', content: 'x'.repeat(5_000) };
  const r = rig([answer()], { maxChars: () => 2_000, record: () => recorder(lines), ask: async (p) => (sent.push(p), { text: answer() }) });
  const out = await r.dev.propose(req({ input: input({ files: [big] }) }));
  assert.equal(out.status, 'refused');
  assert.match((out as { message: string }).message, /jobs\.context\.maxChars/);
  assert.equal(sent.length, 0, 'nothing was sent to the model');
  // What was left out to fit is recorded first; still over the cap, the call is refused
  assert.match(lines[lines.length - 1]!, /"outcome":"refused"/);
  // under the cap, and with no cap (0 or unset), the same input goes through
  assert.equal((await rig([answer()], { maxChars: () => 50_000 }).dev.propose(req({ input: input({ files: [big] }) }))).status, 'proposed');
  assert.equal((await rig([answer()], { maxChars: () => 0 }).dev.propose(req({ input: input({ files: [big] }) }))).status, 'proposed');
  assert.equal((await rig([answer()]).dev.propose(req({ input: input({ files: [big] }) }))).status, 'proposed');
});

test('D4 guard 2: the credit cap is checked BEFORE every call (also the widened re-call); a cap stops with code credit-cap and nothing is sent', async () => {
  const order: string[] = [];
  const breach = { scope: 'run' as const, used: 41, limit: 40 };
  const lines: string[] = [];
  const r = rig([answer()], {
    guard: async () => { order.push('guard'); throw new CreditCapError(breach as never); },
    ask: async () => (order.push('ask'), { text: answer() }),
    record: () => recorder(lines),
  });
  const out = await r.dev.propose(req());
  assert.deepEqual(order, ['guard'], 'the guard ran and the model was never asked');
  assert.equal(out.status, 'model_unavailable');
  assert.equal((out as { code?: string }).code, 'credit-cap');
  assert.equal(lines.length, 1, 'the refusal is in the record');
  // the widened re-call is guarded too: guard, ask, guard, ask
  const seq: string[] = [];
  const two = rig([answer({ missingContext: ['src/b.ts'] }), answer()], { guard: async () => void seq.push('guard'), ask: async () => (seq.push('ask'), { text: seq.filter((x) => x === 'ask').length === 1 ? answer({ missingContext: ['src/b.ts'] }) : answer() }) });
  await two.dev.propose(req({ exists: async () => true, widen: async () => ({ files: [{ path: 'src/b.ts', content: 'b' }], graph: [] }) }));
  assert.deepEqual(seq, ['guard', 'ask', 'guard', 'ask']);
});

test('D4 guard 3: each call writes its record line (proposed, malformed, ask failed, and BOTH calls of a widened round), as the Rust path wrote its trace', async () => {
  const lines: string[] = [];
  const rec = () => recorder(lines);
  await rig([answer()], { record: rec }).dev.propose(req());
  await rig(['not json', 'not json'], { record: rec }).dev.propose(req());
  await rig([answer()], { record: rec, ask: async () => { throw new Error('boom'); } }).dev.propose(req());
  assert.deepEqual(lines.map((l) => /"outcome":"([a-z]+)"/.exec(l)![1]), ['ok', 'malformed', 'malformed', 'error'], 'a malformed answer and its one repeat are both recorded');
  lines.length = 0;
  let n = 0;
  await rig([], { record: rec, ask: async () => ({ text: n++ === 0 ? answer({ missingContext: ['src/b.ts'] }) : answer() }) }).dev.propose(req({ exists: async () => true, widen: async () => ({ files: [{ path: 'src/b.ts', content: 'b' }], graph: [] }) }));
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /"action":"development"/);
  assert.match(lines[1]!, /"action":"development-widened"/);
});

test('A request over the input cap leaves out snapshots, then tests, then the latest files; never one a plan item names', () => {
  const f = (path: string, n = 100) => ({ path, content: 'x'.repeat(n) });
  const input = { task: 't', criteria: [], items: [{ id: 'i1', criterion: 1, files: [{ path: 'src/App.tsx' }] }], files: [f('src/App.tsx'), f('src/Other.tsx'), f('src/App.spec.tsx'), f('src/__snapshots__/App.spec.tsx.snap')] } as unknown as DeveloperInput;
  const size = (x: DeveloperInput): number => x.files.reduce((n, y) => n + y.content.length, 0);
  const out = fitToCap(input, size, 250);
  assert.deepEqual(out.dropped, ['src/__snapshots__/App.spec.tsx.snap', 'src/App.spec.tsx']);
  assert.deepEqual(out.input.files.map((x) => x.path), ['src/App.tsx', 'src/Other.tsx']);
  assert.deepEqual(fitToCap(input, size, 50).input.files.map((x) => x.path), ['src/App.tsx'], 'the named file stays even when it alone is over');
});
