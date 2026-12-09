// Mutant-killing tests for pipeline/setup.ts (mutation/REPORT.md). A scripted git port instead of real repositories, so each branch of
// Setup is reached directly: the default branch read two ways, every refusal's exact words, the trace lines, the order of git steps,
// the failure of each step, and the run-state file. Invented data only.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GitStep, PipelineGitPort } from '../../src/devagent/pipeline/gitOps';
import { SetupState, dirtyTreeReason, setupBranch } from '../../src/devagent/pipeline/setup';
import { setResilienceSink, type ResilienceEvent } from '../../src/resilience/report';

type Script = {
  head?: { kind: 'branch'; name: string } | { kind: 'detached' };
  base?: string | undefined | Error;
  dirty?: string[];
  local?: boolean;
  remote?: boolean | undefined;
  fetch?: GitStep;
  switchTo?: GitStep;
  pull?: GitStep;
  create?: GitStep;
  throws?: string;
};

function rig(s: Script) {
  const log: string[] = [];
  const git = {
    currentBranch: async () => {
      if (s.throws) throw new Error(s.throws);
      return s.head ?? { kind: 'branch', name: 'main' };
    },
    defaultBranch: async () => {
      if (s.base instanceof Error) throw s.base;
      return 'base' in s ? s.base : 'main';
    },
    statusPaths: async () => (log.push('status'), s.dirty ?? []),
    localBranchExists: async (n: string) => (log.push(`local ${n}`), s.local ?? false),
    remoteBranchExists: async (n: string) => (log.push(`remote ${n}`), 'remote' in s ? s.remote : false),
    fetchBranch: async (n: string) => (log.push(`fetch ${n}`), s.fetch ?? { ok: true }),
    switchTo: async (n: string) => (log.push(`switch ${n}`), s.switchTo ?? { ok: true }),
    pullFastForward: async () => (log.push('pull'), s.pull ?? { ok: true }),
    createBranch: async (n: string) => (log.push(`create ${n}`), s.create ?? { ok: true }),
  } as unknown as PipelineGitPort;
  const traces: string[] = [];
  const names: string[] = [];
  const run = (over: { label?: string; name?: string | undefined; recorded?: string; protectedBranches?: string[] } = {}) =>
    setupBranch({
      git,
      ...(over.label ? { label: over.label } : {}),
      branchName: async () => (names.push('asked'), 'name' in over ? over.name : 'feature/ABC-1-x'),
      ...(over.recorded ? { recorded: over.recorded } : {}),
      ...(over.protectedBranches ? { protectedBranches: over.protectedBranches } : {}),
      trace: (l) => traces.push(l),
    });
  return { log, traces, names, run };
}

const fail = (reason: string) => ({ ok: false, reason });

test('a detached HEAD is refused with its exact words, and the label leads the reason', async () => {
  const REASON = 'The checkout is on a detached HEAD, so Setup did not touch it: a commit there belongs to no branch. Switch to a branch first, then run it again.';
  assert.deepEqual(await rig({ head: { kind: 'detached' } }).run(), fail(REASON));
  assert.deepEqual(await rig({ head: { kind: 'detached' } }).run({ label: 'widget-api' }), fail(`widget-api: ${REASON}`));
});

test('already on a working branch: left alone, traced, nothing asked and nothing run; the label shows in the trace', async () => {
  const a = rig({ head: { kind: 'branch', name: 'feature/ABC-1-x' } });
  assert.deepEqual(await a.run(), { ok: true, branch: 'feature/ABC-1-x', how: 'already-on-branch' });
  assert.deepEqual(a.traces, ['[jobs-devagent] setup: already on feature/ABC-1-x']);
  assert.deepEqual(a.log, []);
  const b = rig({ head: { kind: 'branch', name: 'feature/ABC-1-x' } });
  await b.run({ label: 'widget-api' });
  assert.deepEqual(b.traces, ['[jobs-devagent] setup: already on feature/ABC-1-x in widget-api']);
});

test('the default branch is read from git, or from the conventional names when git cannot say', async () => {
  for (const name of ['main', 'master', 'develop', 'trunk']) {
    const r = rig({ head: { kind: 'branch', name }, base: undefined });
    assert.deepEqual(await r.run(), { ok: true, branch: 'feature/ABC-1-x', how: 'created' }, name);
    assert.deepEqual(r.log, ['status', 'local feature/ABC-1-x', 'remote feature/ABC-1-x', 'pull', 'create feature/ABC-1-x'], name);
  }
  const failing = rig({ head: { kind: 'branch', name: 'trunk' }, base: new Error('no remote') });
  assert.equal((await failing.run()).ok, true);
  const odd = rig({ head: { kind: 'branch', name: 'feature/x' }, base: undefined });
  assert.deepEqual(await odd.run(), { ok: true, branch: 'feature/x', how: 'already-on-branch' });
});

test('a protected branch with no readable default is refused, and says which', async () => {
  const REASON = (n: string) => `The checkout is on ${n}, a protected branch, and its default branch could not be read, so Setup did not create the ticket branch. Switch to the ticket's branch yourself, then run it again.`;
  assert.deepEqual(await rig({ head: { kind: 'branch', name: 'release/1.2' }, base: undefined }).run(), fail(REASON('release/1.2')));
  assert.deepEqual(await rig({ head: { kind: 'branch', name: 'staging' }, base: undefined }).run({ protectedBranches: ['staging'], label: 'api' }), fail(`api: ${REASON('staging')}`));
});

test('a protected branch that is not the default is left for the ticket branch: switch to the default first', async () => {
  const r = rig({ head: { kind: 'branch', name: 'release/1.2' }, base: 'main' });
  assert.deepEqual(await r.run(), { ok: true, branch: 'feature/ABC-1-x', how: 'created' });
  assert.deepEqual(r.log, ['status', 'local feature/ABC-1-x', 'remote feature/ABC-1-x', 'switch main', 'pull', 'create feature/ABC-1-x']);
  const own = rig({ head: { kind: 'branch', name: 'staging' }, base: 'main' });
  assert.equal((await own.run({ protectedBranches: ['staging'] })).ok, true);
  assert.ok(own.log.includes('switch main'));
});

test('on the default branch no switch to it is made; the pull and create follow in order, traced with the label', async () => {
  const r = rig({ base: 'main' });
  const out = await r.run({ label: 'api' });
  assert.deepEqual(out, { ok: true, branch: 'feature/ABC-1-x', how: 'created' });
  assert.deepEqual(r.log, ['status', 'local feature/ABC-1-x', 'remote feature/ABC-1-x', 'pull', 'create feature/ABC-1-x']);
  assert.deepEqual(r.traces, ['[jobs-devagent] setup: main is up to date in api (git pull --ff-only)', '[jobs-devagent] setup: created feature/ABC-1-x from main in api']);
  const plain = rig({});
  await plain.run();
  assert.deepEqual(plain.traces, ['[jobs-devagent] setup: main is up to date (git pull --ff-only)', '[jobs-devagent] setup: created feature/ABC-1-x from main']);
});

test('a dirty tree is refused with the files named, traced, and nothing else is run', async () => {
  const r = rig({ dirty: ['a.txt', 'b.txt'] });
  assert.deepEqual(await r.run(), fail(dirtyTreeReason(['a.txt', 'b.txt'])));
  assert.deepEqual(r.log, ['status']);
  assert.deepEqual(r.traces, ['[jobs-devagent] setup refused: uncommitted changes']);
  const l = rig({ dirty: ['a.txt'] });
  const out = await l.run({ label: 'api' });
  assert.deepEqual(out, fail(`api: ${dirtyTreeReason(['a.txt'])}`));
  assert.deepEqual(l.traces, ['[jobs-devagent] setup refused: uncommitted changes in api']);
  assert.deepEqual(l.names, [], 'the name is not built for a dirty tree');
});

test('the branch name: a recorded one is reused and not asked for; none built is a refusal; one that is the default or protected is refused', async () => {
  const rec = rig({});
  assert.equal((await rec.run({ recorded: 'feature/ABC-9-r' })).ok, true);
  assert.deepEqual(rec.names, []);
  assert.ok(rec.log.includes('create feature/ABC-9-r'));
  assert.deepEqual(await rig({}).run({ name: undefined }), fail('The ticket branch name could not be built, so Setup did not create it.'));
  assert.deepEqual(await rig({}).run({ name: '' }), fail('The ticket branch name could not be built, so Setup did not create it.'));
  const PATTERN = (n: string) => `The branch pattern gives ${n}, which is the default or a protected branch, so Setup did not create it. Change jobs.git.branchPattern.`;
  assert.deepEqual(await rig({}).run({ name: 'main' }), fail(PATTERN('main')));
  assert.deepEqual(await rig({}).run({ name: 'release/9', label: 'api' }), fail(`api: ${PATTERN('release/9')}`));
  assert.deepEqual(await rig({}).run({ name: 'staging', protectedBranches: ['staging'] }), fail(PATTERN('staging')));
  assert.deepEqual(await rig({ head: { kind: 'branch', name: 'integration' }, base: 'integration' }).run({ name: 'integration' }), fail(PATTERN('integration')));
  const g = rig({});
  await g.run({ name: 'main' });
  assert.deepEqual(g.log, ['status'], 'nothing past the status was run');
});

test('an existing local branch is switched to without a fetch or a remote question', async () => {
  const r = rig({ local: true });
  assert.deepEqual(await r.run(), { ok: true, branch: 'feature/ABC-1-x', how: 'switched' });
  assert.deepEqual(r.log, ['status', 'local feature/ABC-1-x', 'switch feature/ABC-1-x']);
  assert.deepEqual(r.traces, ['[jobs-devagent] setup: switched to the existing branch feature/ABC-1-x']);
  const l = rig({ local: true });
  await l.run({ label: 'api' });
  assert.deepEqual(l.traces, ['[jobs-devagent] setup: switched to the existing branch feature/ABC-1-x in api']);
});

test('a branch only on the remote is fetched, then switched to; each failure has its words', async () => {
  const r = rig({ remote: true });
  assert.deepEqual(await r.run(), { ok: true, branch: 'feature/ABC-1-x', how: 'switched' });
  assert.deepEqual(r.log, ['status', 'local feature/ABC-1-x', 'remote feature/ABC-1-x', 'fetch feature/ABC-1-x', 'switch feature/ABC-1-x']);
  assert.deepEqual(r.traces, ['[jobs-devagent] setup: switched to the existing remote branch feature/ABC-1-x']);
  assert.deepEqual(await rig({ remote: true, fetch: { ok: false, message: 'no route' } }).run({ label: 'api' }), fail('api: feature/ABC-1-x exists on the remote but could not be fetched: no route'));
  const f = rig({ remote: true, fetch: { ok: false, message: 'no route' } });
  await f.run();
  assert.ok(!f.log.some((l) => l.startsWith('switch')), 'no switch after a failed fetch');
  assert.deepEqual(await rig({ local: true, switchTo: { ok: false, message: 'would overwrite' } }).run(), fail('Could not switch to the existing branch feature/ABC-1-x: would overwrite'));
});

test('a remote that cannot be asked warns in the trace and carries on from local; one that says no does not warn', async () => {
  const r = rig({ remote: undefined });
  assert.equal((await r.run({ label: 'api' })).ok, true);
  assert.equal(r.traces[0], '[jobs-devagent] setup warning: could not ask the remote whether feature/ABC-1-x exists in api; continuing from local');
  const q = rig({ remote: undefined });
  await q.run();
  assert.equal(q.traces[0], '[jobs-devagent] setup warning: could not ask the remote whether feature/ABC-1-x exists; continuing from local');
  const no = rig({ remote: false });
  await no.run();
  assert.ok(!no.traces.some((t) => t.includes('warning')));
  const loc = rig({ local: true, remote: undefined });
  await loc.run();
  assert.ok(!loc.traces.some((t) => t.includes('warning')), 'a local branch never asks the remote');
});

test('a failed pull warns with its first line and is reported as a fall back; the branch is still made from local', async () => {
  const events: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void events.push(e) });
  try {
    const r = rig({ pull: { ok: false, message: 'There is no tracking information\nsecond line' } });
    assert.deepEqual(await r.run({ label: 'api' }), { ok: true, branch: 'feature/ABC-1-x', how: 'created' });
    assert.equal(r.traces[0], '[jobs-devagent] setup warning: git pull --ff-only failed in api (There is no tracking information); continuing from local main');
    assert.ok(!r.traces.some((t) => t.includes('is up to date')));
    assert.deepEqual(events, [{ kind: 'git_transient', outcome: 'fell-back', attempts: 1, subject: 'pull', via: 'skip', stage: 'setup', sample: 'There is no tracking information\nsecond line' }]);
    const crlf = rig({ pull: { ok: false, message: 'first\r\nsecond' } });
    await crlf.run();
    assert.ok(crlf.traces[0]!.includes('(first)'));
    events.length = 0;
    await rig({}).run();
    assert.deepEqual(events, [], 'a pull that worked reports nothing');
  } finally {
    setResilienceSink({ report: () => undefined });
  }
});

test('a failed switch to the default and a failed create have their own words', async () => {
  assert.deepEqual(await rig({ head: { kind: 'branch', name: 'release/1' }, switchTo: { ok: false, message: 'locked' } }).run(), fail('Could not switch to the default branch (main): locked'));
  assert.deepEqual(await rig({ create: { ok: false, message: 'already exists' } }).run({ label: 'api' }), fail('api: Could not create feature/ABC-1-x: already exists'));
  const r = rig({ head: { kind: 'branch', name: 'release/1' }, switchTo: { ok: false, message: 'locked' } });
  await r.run();
  assert.ok(!r.log.includes('pull'), 'no pull after a failed switch');
});

test('any exception from git is caught and named', async () => {
  assert.deepEqual(await rig({ throws: 'git is not installed' }).run(), fail("Setup could not read or change the checkout's branch: git is not installed"));
  const git = { currentBranch: async () => { throw 'plain text'; } } as unknown as PipelineGitPort;
  assert.deepEqual(await setupBranch({ git, branchName: async () => 'x', trace: () => undefined }), fail("Setup could not read or change the checkout's branch: plain text"));
});

test('dirtyTreeReason: the label, the list, and the cap of 20 with the count of the rest', () => {
  assert.equal(dirtyTreeReason(['a'], 'api'), 'api: The checkout has uncommitted changes (a), so J.O.B.S did not create the ticket branch and nothing was written. Nothing was stashed or discarded. Commit, stash or remove them yourself, then run it again.');
  const twenty = Array.from({ length: 20 }, (_, i) => `f${i}`);
  assert.ok(!dirtyTreeReason(twenty).includes(' more'), 'exactly 20 is not capped');
  assert.ok(dirtyTreeReason(twenty).includes('(f0, f1,'));
  const more = dirtyTreeReason([...twenty, 'f20', 'f21']);
  assert.ok(more.includes('f19 and 2 more)'), more);
  assert.ok(!more.includes('f20'));
});

test('SetupState: the file is <storage>/setup/<KEY>.json with the ticket and branches; reads keep strings only; a bad file reads as empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-setup-state-'));
  try {
    const s = new SetupState(dir, 'abc-1');
    const mixed = new SetupState(dir, 'Xyz-9');
    await mixed.record('api', 'feature/m');
    assert.ok(readdirSync(join(dir, 'setup')).includes('XYZ-9.json'), 'the key is upper-cased in the file name');
    assert.deepEqual(await s.read(), {});
    await s.record('api', 'feature/a');
    await s.record('web', 'feature/b');
    const file = join(dir, 'setup', 'ABC-1.json');
    assert.ok(existsSync(file));
    const text = readFileSync(file, 'utf8');
    assert.equal(text, `${JSON.stringify({ ticket: 'ABC-1', branches: { api: 'feature/a', web: 'feature/b' } }, null, 2)}\n`);
    assert.deepEqual(await s.read(), { api: 'feature/a', web: 'feature/b' });
    await s.record('api', 'feature/c');
    assert.deepEqual(await new SetupState(dir, 'ABC-1').read(), { api: 'feature/c', web: 'feature/b' });

    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, JSON.stringify({ branches: { api: 'ok', n: 3, o: { x: 1 }, nul: null } }), 'utf8');
    assert.deepEqual(await s.read(), { api: 'ok' });
    writeFileSync(file, JSON.stringify({ branches: 'nope' }), 'utf8');
    assert.deepEqual(await s.read(), {});
    writeFileSync(file, JSON.stringify({ branches: null }), 'utf8');
    assert.deepEqual(await s.read(), {});
    writeFileSync(file, 'not json', 'utf8');
    assert.deepEqual(await s.read(), {});
    assert.deepEqual(await new SetupState(dir, 'OTHER-1').read(), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
