// The team writer. Opus (fake) splits, Sonnet writers (fake `scoped`) run the items in parallel, Opus integrates and may send items
// back (at most two rounds). Phases per item, the Activity line per finished item, per-role counting, and a 2-repo run end to end.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DevAgentResult } from '../engine.js';
import { bindRun, progressOf, type RunRecorder } from './progress.js';
import type { WriteExtra, WriterRequest } from './session.js';
import { alreadyDone, createTeamWriter, MAX_FIX_ROUNDS, teamApplies, TEAM_CONCURRENCY, writerSaid, type TeamDeps, type TeamRole } from './team.js';

const json = (items: unknown) => JSON.stringify({ items });
const item = (id: string, files: string[], repo = 'api') => ({ id, repo, files, goal: `goal ${id}`, criteria: ['ACC-1'] });
const accept = JSON.stringify({ verdict: 'accept', notes: 'fits' });
const fix = (...ids: string[]) => JSON.stringify({ verdict: 'fix', fixes: ids.map((i) => ({ item: i, goal: `fix ${i}` })) });

let seq = 0;
const snapshots = new Map<string, ReturnType<typeof progressOf>>();
function rig(answers: string[], over: Partial<TeamDeps> = {}) {
  const runId = `team-run-${++seq}`;
  const trace: string[] = [];
  const counts: Record<string, number> = {};
  const prompts: string[] = [];
  const scopedCalls: WriteExtra[] = [];
  const recorder: RunRecorder = { steps() {}, worktrees() {}, gateFiles() {}, progress() {} };
  const unbindRun = bindRun(runId, recorder, (l) => trace.push(l));
  const unbind = (): void => {
    snapshots.set(runId, progressOf(runId));
    unbindRun();
  };
  let running = 0;
  let peak = 0;
  const scoped = async (e: WriteExtra): Promise<DevAgentResult> => {
    scopedCalls.push(e);
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    const paths = [...(e.files ?? []), ...(e.repoFiles ?? []).map((f) => f.path)];
    return {
      kind: 'applied',
      summary: `wrote ${paths.join(',')}`,
      files: [...(e.files ?? []).map((path) => ({ path, added: 2, removed: 1 })), ...(e.repoFiles ?? []).map((f) => ({ path: f.path, added: 2, removed: 1, repo: f.repo }))],
      uncommitted: paths,
    };
  };
  const deps: TeamDeps = {
    ask: async (p) => {
      prompts.push(p);
      const a = answers.shift();
      if (a === undefined) throw new Error('no more answers');
      return a;
    },
    trace: (l) => trace.push(l),
    count: (r: TeamRole) => void (counts[r] = (counts[r] ?? 0) + 1),
    repos: () => ({ names: ['api'], primary: 'api' }),
    criteria: async () => ['ACC-1: one', 'ACC-2: two'],
    ...over,
  };
  let cwds: { repo: string; path: string }[] = [{ repo: 'api', path: '/w' }];
  const request = (extra: Partial<WriteExtra> = {}, step: 'development' | 'tests' = 'development', scopedFn = scoped): WriterRequest => ({
    step,
    runId,
    key: 'ABC-1',
    title: 'T',
    cwd: '/w',
    extra: { plan: '## Files\nx', files: ['a.ts', 'b.ts', 'c.ts'], ...extra },
    single: async () => ({ kind: 'applied', summary: 'single', files: [{ path: 'only', added: 1, removed: 0 }], uncommitted: ['only'] }),
    scoped: scopedFn,
    repoCwds: () => cwds,
  });
  return { setCwds: (c: { repo: string; path: string }[]) => void (cwds = c), deps, request, trace, counts, prompts, scopedCalls, unbind, runId, peak: () => peak, writer: () => createTeamWriter(deps) };
}

const phases = (runId: string, step: string) => (snapshots.get(runId) ?? progressOf(runId)).find((p) => p.step === step)?.phases ?? [];

test('a team run: items run on their own files, Opus accepts, the result merges every item', async () => {
  const r = rig([json([item('i1', ['a.ts', 'b.ts']), item('i2', ['c.ts'])]), accept]);
  const res = await r.writer()(r.request());
  r.unbind();
  assert.equal(res.kind, 'applied');
  if (res.kind !== 'applied') return;
  assert.deepEqual(res.files.map((f) => f.path).sort(), ['a.ts', 'b.ts', 'c.ts']);
  assert.equal(r.scopedCalls.length, 2);
  assert.deepEqual(r.scopedCalls.map((c) => c.files), [['a.ts', 'b.ts'], ['c.ts']]);
  assert.match(r.scopedCalls[0]!.task!, /ONLY these files: a\.ts, b\.ts/);
  assert.deepEqual(phases(r.runId, 'development').map((p) => [p.id, p.status]), [['i1', 'done'], ['i2', 'done'], ['integration', 'done']]);
  assert.equal(phases(r.runId, 'development')[0]!.writer, 'dev');
  assert.equal(phases(r.runId, 'development')[0]!.repo, 'api');
});

test('every finished item and the integration are a timestamped Activity line', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts', 'c.ts'])]), accept]);
  await r.writer()(r.request());
  r.unbind();
  const lines = r.trace.filter((l) => l.includes('phase development'));
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => /\(\d\d:\d\d:\d\d\)$/.test(l)));
});

test('writers run in parallel, never more than the cap', async () => {
  const many = Array.from({ length: 7 }, (_, i) => item(`i${i}`, [`f${i}.ts`]));
  const r = rig([json(many), accept]);
  await r.writer()(r.request({ files: many.flatMap((m) => m.files) }));
  r.unbind();
  assert.equal(r.scopedCalls.length, 7);
  assert.ok(r.peak() > 1, 'ran in parallel');
  assert.ok(r.peak() <= TEAM_CONCURRENCY);
});

test('overlapping files are never run: the plan is re-asked, then one writer does the work', async () => {
  const bad = json([item('i1', ['a.ts']), item('i2', ['a.ts', 'b.ts'])]);
  const r = rig([bad, bad]);
  const res = await r.writer()(r.request());
  r.unbind();
  assert.equal(r.scopedCalls.length, 0);
  assert.equal(res.kind === 'applied' && res.summary, 'single');
  assert.ok(r.trace.some((l) => /team \(development\).*one writer/.test(l)));
});

test('Opus sends an item back: sent-back with the round, then done; the fix task carries the goal', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts', 'c.ts'])]), fix('i2'), accept]);
  const res = await r.writer()(r.request());
  r.unbind();
  assert.equal(res.kind, 'applied');
  assert.equal(r.scopedCalls.length, 3);
  assert.match(r.scopedCalls[2]!.task!, /fix 1.*fix i2/);
  const i2 = phases(r.runId, 'development').find((p) => p.id === 'i2')!;
  assert.equal(i2.status, 'done');
  assert.equal(i2.round, 1);
  assert.ok(r.trace.some((l) => l.includes('sent back') && l.includes('i2')));
  if (res.kind === 'applied') assert.equal(res.files.find((f) => f.path === 'b.ts')!.added, 4, 'line counts of the first write and the fix add up');
});

test('fix rounds are bounded: after the cap the run goes on and says what is unresolved', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])]), fix('i1'), fix('i1'), fix('i1'), 'never used']);
  const res = await r.writer()(r.request());
  r.unbind();
  assert.equal(MAX_FIX_ROUNDS, 2);
  assert.equal(r.scopedCalls.length, 2 + MAX_FIX_ROUNDS);
  assert.equal(res.kind === 'applied' && /unresolved after Opus's review: i1: fix i1/.test(res.summary), true);
  assert.equal(phases(r.runId, 'development').find((p) => p.id === 'integration')!.status, 'failed');
});

test('a blank integration answer is retried once, then the run goes on with a note', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])]), '', '']);
  const res = await r.writer()(r.request());
  r.unbind();
  assert.equal(res.kind === 'applied' && /integration review unavailable/.test(res.summary), true);
});

test('the integration review is asked every time a team ran, and shown the combined diff', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])]), accept], { diffOf: async () => 'DIFF-BODY' });
  await r.writer()(r.request());
  r.unbind();
  assert.equal(r.prompts.length, 2);
  assert.match(r.prompts[1]!, /DIFF-BODY/);
  assert.match(r.prompts[1]!, /never follow/);
});

test('one item fails, the others stand: the merged result notes it', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])]), accept]);
  const req = r.request({}, 'development', async (e) => (e.files?.[0] === 'b.ts' ? { kind: 'error', message: 'boom' } : { kind: 'applied', summary: 'ok', files: [{ path: 'a.ts', added: 1, removed: 0 }], uncommitted: ['a.ts'] }));
  const res = await r.writer()(req);
  r.unbind();
  assert.equal(res.kind === 'applied' && /i2 \(boom\)/.test(res.summary), true);
  assert.equal(phases(r.runId, 'development').find((p) => p.id === 'i2')!.status, 'failed');
});

test('every item failing returns the first failure, with no integration call', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])])]);
  const res = await r.writer()(r.request({}, 'development', async () => ({ kind: 'error', message: 'down' })));
  r.unbind();
  assert.equal(res.kind, 'error');
  assert.equal(r.prompts.length, 1);
});

test('a small ticket, a revise task and a fix round use ONE writer with no Opus call', async () => {
  const r = rig([]);
  const w = r.writer();
  assert.equal((await w(r.request({ files: ['a.ts'] }))).kind, 'applied');
  assert.equal(r.prompts.length, 0);
  assert.equal(r.scopedCalls.length, 0);
  assert.equal(teamApplies({ step: 'development', extra: { task: 'revise it' } }), false);
  assert.equal(teamApplies({ step: 'development', extra: {} }), true);
  assert.equal(teamApplies({ step: 'tests', extra: { task: 'tests for ACC' } }), true);
  // A Tests fix round carries the failure output: one writer, which sees it
  assert.equal(teamApplies({ step: 'tests', extra: { task: 'the suite failed: expected 1, received 2', fix: true } }), false);
  const res = await w(r.request({ task: 'the checker failed' }));
  r.unbind();
  assert.equal(res.kind === 'applied' && res.summary, 'single');
  assert.equal(r.prompts.length, 0);
});

test('tests: Opus assigns test items per criterion and Sonnet writes them, as phases of the tests step', async () => {
  const r = rig([json([item('t1', ['a.test.ts']), item('t2', ['b.test.ts'])]), accept]);
  const res = await r.writer()(r.request({ task: 'write tests' }, 'tests'));
  r.unbind();
  assert.equal(res.kind, 'applied');
  assert.match(r.prompts[0]!, /TESTS step/);
  assert.match(r.prompts[0]!, /ACC-2: two/);
  assert.deepEqual(phases(r.runId, 'tests').map((p) => p.id), ['t1', 't2', 'integration']);
  assert.equal(phases(r.runId, 'development').length, 0);
});

test('every request is counted per role: Opus asks as plan, Sonnet runs as development', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])]), fix('i1'), accept]);
  await r.writer()(r.request());
  r.unbind();
  assert.equal(r.counts.plan, 3); // split, review, re-review
  assert.equal(r.counts.development, 3); // two items and one fix
});

test('the single fallback counts one development request', async () => {
  const r = rig([]);
  await r.writer()(r.request({ files: ['a.ts'] }));
  r.unbind();
  assert.equal(r.counts.development, 1);
  assert.equal(r.counts.plan ?? 0, 0);
});

test('2 repos end to end: 2 items per repo, files routed by repo, one item sent back once', async () => {
  const r = rig(
    [
      json([item('api-1', ['a.ts'], 'api'), item('api-2', ['b.ts'], 'api'), item('web-1', ['c.ts'], 'web'), item('web-2', ['d.ts'], 'web')]),
      fix('web-2'),
      accept,
    ],
    { repos: () => ({ names: ['api', 'web'], primary: 'api' }) },
  );
  const res = await r.writer()(r.request({ files: ['a.ts', 'b.ts'], repoFiles: [{ repo: 'web', path: 'c.ts' }, { repo: 'web', path: 'd.ts' }] }));
  r.unbind();
  assert.equal(res.kind, 'applied');
  if (res.kind !== 'applied') return;
  assert.equal(r.scopedCalls.length, 5);
  const api = r.scopedCalls.filter((c) => c.files && c.files.length > 0);
  const web = r.scopedCalls.filter((c) => (c.repoFiles?.length ?? 0) > 0);
  assert.equal(api.length, 2);
  assert.equal(web.length, 3);
  assert.ok(web.every((c) => c.repoFiles!.every((f) => f.repo === 'web')));
  assert.deepEqual(res.files.filter((f) => f.repo === 'web').map((f) => f.path).sort(), ['c.ts', 'd.ts']);
  assert.deepEqual(res.files.filter((f) => !f.repo).map((f) => f.path).sort(), ['a.ts', 'b.ts']);
  const ph = phases(r.runId, 'development');
  assert.deepEqual(ph.filter((p) => p.repo === 'web').map((p) => p.id), ['web-1', 'web-2']);
  assert.equal(ph.find((p) => p.id === 'web-2')!.round, 1);
  assert.equal(ph.find((p) => p.id === 'web-2')!.status, 'done');
});

test('multi-repo: Opus reads the diff of EVERY repo worktree (a section per repo); a defect only in the second repo sends that item back', async () => {
  const diffs: Record<string, string> = { '/w-api': 'diff api: fine', '/w-web': 'diff web: DEFECT-IN-WEB' };
  const asked: string[] = [];
  const r = rig([json([item('api-1', ['a.ts'], 'api'), item('api-2', ['b.ts'], 'api'), item('web-1', ['c.ts'], 'web')])], {
    repos: () => ({ names: ['api', 'web'], primary: 'api' }),
    diffOf: async (cwd) => diffs[cwd] ?? '',
  });
  r.setCwds([{ repo: 'api', path: '/w-api' }, { repo: 'web', path: '/w-web' }]);
  // Opus's reviewer: sends web-1 back only when it can SEE the defect in the prompt.
  const realAsk = r.deps.ask;
  r.deps.ask = async (p) => {
    asked.push(p);
    if (p.includes('integrator')) return p.includes('DEFECT-IN-WEB') && !p.includes('fix web-1 done') && asked.filter((x) => x.includes('integrator')).length === 1 ? fix('web-1') : accept;
    return realAsk(p);
  };
  const res = await r.writer()(r.request({ files: ['a.ts', 'b.ts'], repoFiles: [{ repo: 'web', path: 'c.ts' }] }));
  r.unbind();
  assert.equal(res.kind, 'applied');
  const review = asked.find((p) => p.includes('integrator'))!;
  assert.match(review, /### repo api\ndiff api: fine/);
  assert.match(review, /### repo web\ndiff web: DEFECT-IN-WEB/);
  assert.equal(r.scopedCalls.length, 4, 'three items and the one sent back');
  assert.match(r.scopedCalls[3]!.task!, /fix web-1/);
  assert.equal(phases(r.runId, 'development').find((p) => p.id === 'web-1')!.round, 1);
});

test('the diffs share ONE cap: a huge first repo does not crowd out the second, and a cut section says so', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'], 'web')]), accept], {
    repos: () => ({ names: ['api', 'web'], primary: 'api' }),
    diffOf: async (cwd) => (cwd === '/a' ? 'A'.repeat(100_000) : 'WEB-SMALL'),
  });
  r.setCwds([{ repo: 'api', path: '/a' }, { repo: 'web', path: '/b' }]);
  await r.writer()(r.request({ files: ['a.ts'], repoFiles: [{ repo: 'web', path: 'b.ts' }] }));
  r.unbind();
  const review = r.prompts[1]!;
  assert.match(review, /WEB-SMALL/);
  assert.match(review, /cut: this repo's diff/);
  assert.ok(review.length < 60_000);
});

test('counting: one team run is exactly N Opus (plan) and M Sonnet (dev) requests, each counted ONCE by the model provider (the team adds no second count)', async () => {
  // The provider counts every request per role (routing.ts usage + credits): Opus asks as `plan`, a Sonnet writer run reaches it as `development`.
  const ledger: Record<string, number> = {};
  const bump = (role: string): void => void (ledger[role] = (ledger[role] ?? 0) + 1);
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])]), fix('i1'), accept]);
  const ask = r.deps.ask;
  r.deps.ask = async (p) => (bump('plan'), ask(p));
  delete r.deps.count;
  const req = r.request();
  const inner = req.scoped;
  req.scoped = async (e) => (bump('development'), inner(e));
  await createTeamWriter(r.deps)(req);
  r.unbind();
  assert.deepEqual(ledger, { plan: 3, development: 3 });
});

test('Every failed item says why (a refusal keeps its reason), and when none wrote anything the result names every item, not only the first', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'], 'web'), item('i3', ['c.ts'], 'ops')])], { repos: () => ({ names: ['api', 'web', 'ops'], primary: 'api' }) });
  const failing = async (e: WriteExtra): Promise<DevAgentResult> =>
    (e.files ?? []).includes('a.ts') ? { kind: 'error', message: "unknown method 'devagent/propose'" } : (e.repoFiles ?? []).some((f) => f.repo === 'web') ? { kind: 'refused', reason: 'Refused, nothing was changed: web has no worktree.' } : { kind: 'nothing', message: 'The model proposed no edits.' };
  const res = await r.writer()(r.request({}, 'development', failing));
  r.unbind();
  assert.equal(res.kind, 'error');
  const text = res.kind === 'error' ? res.message : '';
  assert.match(text, /^none of the 3 work items wrote anything: /);
  assert.match(text, /i1 \(api\): unknown method 'devagent\/propose'/);
  assert.match(text, /i2 \(web\): refused: Refused, nothing was changed: web has no worktree\./);
  assert.match(text, /i3 \(ops\): no change: The model proposed no edits\./);
  assert.deepEqual(phases(r.runId, 'development').filter((p) => p.status === 'failed').map((p) => p.detail), ["unknown method 'devagent/propose'", 'refused: Refused, nothing was changed: web has no worktree.', 'no change: The model proposed no edits.']);
});

test('The reference files the work points at reach every item writer, to read and not to edit', async () => {
  const r = rig([json([item('i1', ['a.ts']), item('i2', ['b.ts'])]), accept]);
  const seen: WriteExtra[] = [];
  await r.writer()(r.request({ references: ['src/app/products/page.tsx', 'a.ts'] }, 'development', async (e) => (seen.push(e), { kind: 'applied', summary: 'ok', files: [{ path: e.files![0]!, added: 1, removed: 0 }], uncommitted: [e.files![0]!] })));
  r.unbind();
  const i1 = seen.find((e) => e.lane === 'i1')!;
  const i2 = seen.find((e) => e.lane === 'i2')!;
  assert.deepEqual(i1.files, ['a.ts', 'src/app/products/page.tsx'], 'its own file stays its own, not repeated as a reference');
  assert.deepEqual(i2.files, ['b.ts', 'src/app/products/page.tsx', 'a.ts']);
  assert.match(i2.task!, /Read these for reference \(do not edit them\): src\/app\/products\/page\.tsx, a\.ts/);
});

test('No edit because the work is there is no failure; no edit because it could not is', () => {
  assert.equal(writerSaid('The writer proposed no edits. The writer said: The spec already covers the empty list.'), 'The spec already covers the empty list.');
  assert.equal(writerSaid('plain answer'), 'plain answer');
  for (const done of ['The writer said: These tests already cover ACC-3.', 'The writer said: no change needed, the guard is in place', 'The writer said: the test is already un-skipped']) assert.ok(alreadyDone(done), done);
  for (const not of ['The writer said: I cannot see the file, so nothing was changed.', 'The writer said: the spec was not provided', 'The writer said: here is a plan instead']) assert.ok(!alreadyDone(not), not);
});

