// The post-commit stages of the local Dev pipeline: the repo's own typecheck/test commands, the checker that
// reads the checkout, the writer's retry loop and the breakage report. REAL git in temp repositories; the commands'
// runner, the writer and the sidecar are scripted stand-ins.

import { sharded } from '../../testFixtures/shard.js';
import '../../testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DevAgentInput, DevAgentResult } from '../engine.js';
import { FakeUi } from '../fakePorts.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { fallbackAcceptance, parseProfileCommands, ProcessCheckRunner, profileStem, resolveRepoCommands, type CheckRun, type CheckRunner } from './checks.js';
import { PipelineGit } from './gitOps.js';
import { MAX_FIX_RETRIES, PipelineSession, pipelineResultText, type PipelineSessionDeps, type PostCommitChecks } from './session.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';
import { CriteriaMarks, MemoryMarksStore, setCriteriaMarks } from '../../acceptance/marks.js';

const test = sharded(2);

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepo(): { dir: string; done: () => void } {
  const { dir } = cloneWorld('jobs-post-widget-app-', 'post', (dir) => {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'dev@example.invalid');
    git(dir, 'config', 'user.name', 'Dev');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'README.md'), 'widget-app\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    return { dir };
  });
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Writes a different file body on every call, so each retry has a diff to commit. */
function writer(dir: string) {
  const calls: DevAgentInput[] = [];
  return {
    calls,
    engine: {
      async run(input: DevAgentInput): Promise<DevAgentResult> {
        calls.push(input);
        // The Tests step asks the writer for tests; this stand-in has none to add.
        if (input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'already covered' };
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'src', 'health.ts'), `export const attempt = ${calls.length};\n`);
        return { kind: 'applied', summary: 's', files: [{ path: 'src/health.ts', added: 1, removed: 0 }], uncommitted: ['src/health.ts'] };
      },
    },
  };
}

type Verdicts = { acc: string; met: boolean; reason: string }[];

function setup(dir: string, opts: { runs: CheckRun[]; verdicts?: Verdicts[]; checkout?: boolean; commands?: { typecheck?: string; test?: string }; deps?: Partial<PipelineSessionDeps>; description?: string }) {
  const w = writer(dir);
  const ran: { command: string; cwd: string; timeoutMs: number }[] = [];
  const runs = [...opts.runs];
  const runner: CheckRunner = {
    async run(command, cwd, timeoutMs) {
      ran.push({ command, cwd, timeoutMs });
      return runs.shift() ?? { code: 0, output: '', timedOut: false, ms: 1 };
    },
  };
  const sidecarCalls: { method: string; params: Record<string, unknown> }[] = [];
  const verdicts = [...(opts.verdicts ?? [])];
  const checks: PostCommitChecks = {
    runner,
    root: dir,
    timeoutMs: 1234,
    commands: async () => ({ ...(opts.commands ?? { typecheck: 'npm run build', test: 'npm test' }), source: 'the repo profile' }),
    ...(opts.checkout === false ? { readFile: async (rel: string) => (rel === 'src/health.ts' ? 'export const attempt = 1;\n' : undefined) } : { checkout: () => ({ cwd: dir, addDirs: ['/other/repo'] }) }),
  };
  const session = new PipelineSession({
    engine: w.engine,
    git: new PipelineGit(new NodeCommandRunner(), dir),
    tickets: { getTicket: async (id) => ({ id, title: 'Add a health check', description: opts.description ?? 'Acceptance criteria:\nACC-1: There is a health constant.\nACC-2: The tests pass.', repo: 'acme/widget-app', labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        sidecarCalls.push({ method, params: params as Record<string, unknown> });
        if (method === 'adhoc/branchName') return { branch: 'feature/ABC-123-add-a-health-check' } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        if (method === 'devagent/checksFailed') return { incidentReport: '<storage>/incident-reports/devagent-checks.md' } as T;
        if (method === 'devagent/validate') {
          const v = verdicts.shift() ?? [{ acc: 'ACC-1', met: true, reason: 'ok' }, { acc: 'ACC-2', met: true, reason: 'ok' }];
          return { status: 'validated', verdicts: v, unmet: v.filter((x) => !x.met) } as T;
        }
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: '<storage>',
    ui: new FakeUi(true),
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: () => undefined,
    checks,
    selfReview: { review: async () => ({ ok: true as const, verdict: 'pass' as const, findings: [], criteria: [{ n: 1, met: true }], model: 'test' }) }, // A-05: a host with no reviewer asks before pushing; these tests are about something else
    ...(opts.deps ?? {}),
  });
  return { session, w, ran, sidecarCalls };
}

/** The writer's development and fix passes (the Tests step's own call is not one of them). */
const dev = (t: { w: { calls: DevAgentInput[] } }): DevAgentInput[] => t.w.calls.filter((c) => !c.task?.startsWith('The code change is written and approved'));

const OK: CheckRun = { code: 0, output: 'ok', timedOut: false, ms: 1 };
const FAIL = (output: string): CheckRun => ({ code: 1, output, timedOut: false, ms: 1 });

test('tests run in the checkout after the commit, typecheck first, each with the timeout; both passing and every ACC met is verified', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, OK] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified');
    assert.deepEqual(t.ran.map((x) => x.command), ['npm run build', 'npm test']);
    assert.ok(t.ran.every((x) => x.cwd === dir && x.timeoutMs === 1234));
    assert.equal(git(dir, 'log', '--format=%s', 'main..HEAD'), 'ABC-123 Add a health check');
    assert.match(pipelineResultText(r), /^verified\. Committed [0-9a-f]+ on feature\/ABC-123/);
    assert.match(pipelineResultText(r), /changes 1 file\(s\)/);
    assert.equal(dev(t).length, 1);
    assert.equal(t.w.calls.length, 2, 'development, then the Tests step');
  } finally {
    done();
  }
});

test('The checks write-back revert refuses when the run has no worktree of its own: the person\'s checkout is never touched, and it says so', async () => {
  const { dir, done } = makeRepo();
  try {
    const traces: string[] = [];
    const t = setup(dir, { runs: [], deps: { trace: (l) => void traces.push(l) } });
    const runner = (t.session as unknown as { deps: { checks: PostCommitChecks } }).deps.checks;
    const inner = runner.runner;
    runner.runner = {
      async run(command, cwd, timeoutMs) {
        if (command === 'npm test') {
          writeFileSync(join(dir, 'README.md'), 'rewritten by a snapshot update\n');
          writeFileSync(join(dir, 'coverage.json'), '{}\n');
        }
        return inner.run(command, cwd, timeoutMs);
      },
    };
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified', pipelineResultText(r));
    // This harness has NO worktree of its own (the run works in the person's checkout), and the revert never acts on
    // the person's checkout: it refuses, says so, and leaves the files. The same revert in a run WITH a worktree is tested in sessionWorktree.test.ts.
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'rewritten by a snapshot update' + String.fromCharCode(10), 'no worktree: nothing is put back in the person checkout');
    assert.ok(existsSync(join(dir, 'coverage.json')), 'and nothing is removed from it');
    assert.ok(traces.some((l) => /no worktree of its own, so nothing was put back/.test(l)), traces.join(String.fromCharCode(10)));
  } finally {
    done();
  }
});

test('The commit follows the repo\'s own subject shape from its history, and a Bug is committed as its fix, whole', async () => {
  const { dir, done } = makeRepo();
  try {
    for (const [n, s] of [[7, 'Add the map'], [8, '[Cockpit] fix bulk actions'], [9, 'Bump deps']] as const) {
      writeFileSync(join(dir, `f${n}.txt`), s);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', `[ABC-${n}] - ${s}`);
    }
    const title = '[SHOP] Back from the cart view leads to the home page instead of the item page';
    const t = setup(dir, { runs: [OK, OK], deps: { tickets: { getTicket: async (id) => ({ id, title, description: 'Acceptance criteria:\nACC-1: Back returns to the details page.', repo: 'acme/widget-app', labels: [], type: 'Bug' }) } } });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified', pipelineResultText(r));
    assert.equal(git(dir, 'log', '-1', '--format=%s'), `[ABC-123] - [SHOP] Fix: Back from the cart view leads to the home page instead of the item page`);
  } finally {
    done();
  }
});

test('A history shape the repo\'s commit-msg hook refuses (pull request titles) gives way to the hook\'s rule', async () => {
  const { dir, done } = makeRepo();
  try {
    for (const n of [7, 8, 9]) {
      writeFileSync(join(dir, `f${n}.txt`), String(n));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', `[ABC-${n}] - [Cockpit] change ${n}`);
    }
    mkdirSync(join(dir, '.husky'), { recursive: true });
    writeFileSync(join(dir, '.husky', 'commit-msg'), 'requiredPattern="^ABC-[0-9]+ .*$"\nif ! [[ $message =~ $requiredPattern ]]; then exit 1; fi\n');
    const t = setup(dir, { runs: [OK, OK] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified', pipelineResultText(r));
    assert.equal(git(dir, 'log', '-1', '--format=%s'), 'ABC-123 Add a health check');
  } finally {
    done();
  }
});

test('J6: the checker is given the checkout (and extra repos), every ACC from the ticket, and the changed files from git', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, OK] });
    await t.session.run({ ticketKey: 'ABC-123' });
    const v = t.sidecarCalls.find((c) => c.method === 'devagent/validate')!;
    assert.deepEqual(v.params.checkout, { cwd: dir, addDirs: ['/other/repo'] });
    assert.deepEqual(v.params.acceptance, ['ACC-1: There is a health constant.', 'ACC-2: The tests pass.']);
    assert.deepEqual(v.params.changedFiles, ['src/health.ts']);
    assert.equal(v.params.files, undefined, 'the files are read by the checker, not pasted');
    assert.match(String(v.params.testSummary), /npm test`: passed/);
  } finally {
    done();
  }
});

test('without a CLI (VS Code) the changed files are put in the prompt instead', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, OK], checkout: false });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified');
    const v = t.sidecarCalls.find((c) => c.method === 'devagent/validate')!;
    assert.equal(v.params.checkout, undefined);
    assert.deepEqual(v.params.files, [{ path: 'src/health.ts', content: 'export const attempt = 1;\n' }]);
  } finally {
    done();
  }
});

test('a failing test goes back to the writer with the output; the fix is checked again and only then committed', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, FAIL('1 failing: health is wrong'), OK, OK] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified');
    assert.equal(r.kind === 'verified' ? r.retries : -1, 1);
    assert.equal(dev(t).length, 2);
    assert.match(dev(t)[1]!.task ?? '', /test command `npm test` exited with code 1/);
    assert.match(dev(t)[1]!.task ?? '', /health is wrong/);
    assert.deepEqual(dev(t)[1]!.files, ['src/health.ts'], 'the writer is shown the files it changed');
    assert.equal(git(dir, 'rev-list', '--count', 'main..HEAD'), '1', 'nothing was committed before the checks passed: one commit, after the fix');
  } finally {
    done();
  }
});

test('after MAX_FIX_RETRIES retries it stops with checks_failed, a breakage report, and the work still uncommitted in the worktree', async () => {
  const { dir, done } = makeRepo();
  try {
    const runs: CheckRun[] = [];
    for (let i = 0; i <= MAX_FIX_RETRIES; i++) runs.push(OK, FAIL(`still red ${i}`));
    const ui = new FakeUi(true);
    ui.by['tests-env'] = false; // the person does not go on past the failing test
    const t = setup(dir, { runs, deps: { ui } });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'checks_failed');
    if (r.kind !== 'checks_failed') return;
    assert.equal(r.stage, 'tests');
    assert.equal(r.retries, MAX_FIX_RETRIES);
    assert.equal(dev(t).length, MAX_FIX_RETRIES + 1);
    assert.match(r.detail, /still red 3/);
    assert.equal(r.incidentReport, '<storage>/incident-reports/devagent-checks.md');
    assert.deepEqual(t.sidecarCalls.filter((c) => c.method === 'devagent/checksFailed').map((c) => c.params.stage), ['tests']);
    assert.equal(t.sidecarCalls.filter((c) => c.method === 'devagent/validate').length, 0, 'the checker is not asked while the tests are red');
    assert.equal(git(dir, 'rev-list', '--count', 'main..HEAD'), '0', 'nothing was committed');
    assert.match(git(dir, 'status', '--porcelain', '-uall'), /src\/health\.ts/, 'the work stays in the worktree');
    assert.match(pipelineResultText(r), /not verified/);
  } finally {
    done();
  }
});

test('an unmet ACC goes back to the writer; a timed-out command does not: the work is not verified and says why', async () => {
  const { dir, done } = makeRepo();
  try {
    const unmet: Verdicts = [{ acc: 'ACC-1', met: true, reason: 'ok' }, { acc: 'ACC-2', met: false, reason: 'src/health.ts has no test' }];
    const t = setup(dir, { runs: [OK, OK, { code: null, output: 'hung', timedOut: true, ms: 9 }, OK, OK], verdicts: [unmet] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified');
    assert.match(dev(t)[1]!.task ?? '', /ACC-2 is not met: src\/health\.ts has no test/);
    assert.equal(dev(t).length, 2, 'no writer round for a command that ran out of time');
    assert.match(r.kind === 'verified' ? (r.unverified ?? '') : '', /did not finish within 1 s/);
  } finally {
    done();
  }
});

test('no test command means committed, not verified, and the result says why', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [], commands: {} });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified', 'the person said yes, so it may be pushed');
    assert.match(r.kind === 'verified' ? (r.unverified ?? '') : '', /no test command/);
    assert.match(pipelineResultText(r), /not verified \(no test command/);
  } finally {
    done();
  }
});

test('a checker that cannot run does not fail the work, it leaves it unverified', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, OK] });
    const original = t.sidecarCalls;
    void original;
    const s2 = new PipelineSession({
      ...(t.session as unknown as { deps: ConstructorParameters<typeof PipelineSession>[0] }).deps,
      sidecar: {
        async request<T>(method: string): Promise<T> {
          if (method === 'adhoc/branchName') return { branch: 'feature/ABC-123-add-a-health-check' } as T;
          if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
          return { status: 'model_unavailable', message: 'down' } as T;
        },
      },
    });
    const r = await s2.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified', 'the person said yes, so it may be pushed');
    assert.match(r.kind === 'verified' ? (r.unverified ?? '') : '', /checker could not run \(model_unavailable: down\)/);
  } finally {
    done();
  }
});

// F1a (REVIEW S2): an approval is bound to the verification state it was given for. A commit hook rejects, the writer fixes, the checks run
// again: if the new state is weaker (not verified, or unmet criteria the checker could not read the code for), the earlier yes is not reused.
test('S2: a yes given for a fully verified change is not reused when a hook-fix round leaves it "not verified": the question is asked again', async () => {
  const { dir, done } = makeRepo();
  try {
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nif [ -e .git/jobs-hook-once ]; then exit 0; fi\ntouch .git/jobs-hook-once\necho "hook: lint failed" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const ui = new FakeUi(true);
    const met = [{ acc: 'ACC-1', met: true, reason: 'ok' }, { acc: 'ACC-2', met: true, reason: 'ok' }];
    const t = setup(dir, { runs: [OK, OK, OK, OK], verdicts: [met, [{ acc: 'ACC-1', met: false, reason: 'cannot see it' }, met[1]!]], checkout: false, deps: { ui } });
    (t.session as unknown as { deps: { checks: PostCommitChecks } }).deps.checks.readFile = async (rel: string) => (rel === 'src/health.ts' ? 'x'.repeat(30_000) : undefined);
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.ok(r.kind === 'verified' || r.kind === 'committed', JSON.stringify(r).slice(0, 300));
    const asked = ui.asked('git-commit');
    assert.equal(asked.length, 2, 'the first yes covered a verified change; the weaker state after the fix asks again');
    assert.doesNotMatch(asked[0]!.detail, /not verified/);
    assert.match(asked[1]!.detail, /not verified/);
  } finally {
    done();
  }
});

test('S2: a yes is still reused when the state after the hook fix is the same or stronger (no needless second question)', async () => {
  const { dir, done } = makeRepo();
  try {
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nif [ -e .git/jobs-hook-once ]; then exit 0; fi\ntouch .git/jobs-hook-once\necho "hook: lint failed" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const ui = new FakeUi(true);
    const t = setup(dir, { runs: [OK, OK, OK, OK], deps: { ui } });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified');
    assert.equal(ui.asked('git-commit').length, 1);
  } finally {
    done();
  }
});


// F1a (REVIEW S5): the test-weakening check is wired in before Commit and Push: the question lists what is weakened and carries a guard no mode answers,
// an automatic yes is refused, the person's own yes passes.
async function weakeningRun(answer: { action: 'approve'; auto?: 'autonomous' }): Promise<{ r: Awaited<ReturnType<PipelineSession['run']>>; metas: { guard?: string; detail: string }[]; dir: string; done: () => void }> {
  const { dir, done } = makeRepo();
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'health.test.ts'), 'it("a", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'ABC-1 add a test');
  const t = setup(dir, { runs: [OK, OK, OK, OK] });
  const deps = (t.session as unknown as { deps: PipelineSessionDeps }).deps;
  const base = deps.engine;
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      const r = await base.run(input);
      if (r.kind === 'applied' && !input.task?.startsWith('The code change is written and approved')) writeFileSync(join(dir, 'src', 'health.test.ts'), 'it("a", () => {\n  expect(1).toBe(1);\n});\n');
      return r;
    },
  };
  const ui = new FakeUi(true);
  const metas: { guard?: string; detail: string }[] = [];
  const gateUi = Object.assign(Object.create(ui), {
    confirm: ui.confirm.bind(ui),
    confirmGate: async (_t: string, detail: string, _l: string, meta: { action: string; guard?: string }) => {
      if (meta.action === 'git-commit') {
        metas.push({ ...(meta.guard ? { guard: meta.guard } : {}), detail });
        return answer;
      }
      return { action: 'approve' as const };
    },
  });
  const r = await new PipelineSession({ ...deps, engine, ui: gateUi }).run({ ticketKey: 'ABC-123' });
  return { r, metas, dir, done };
}

test('S5: a change that removes an assertion is listed on the Commit and Push question with a guard; an automatic yes is refused and nothing is committed', async () => {
  const w = await weakeningRun({ action: 'approve', auto: 'autonomous' });
  try {
    assert.equal(w.r.kind, 'uncommitted', JSON.stringify(w.r).slice(0, 300));
    assert.match(w.r.kind === 'uncommitted' ? w.r.reason : '', /weakens or removes tests[\s\S]*src\/health\.test\.ts: removes an assertion/);
    assert.equal(w.metas[0]!.guard, 'weakens or removes a test');
    assert.match(w.metas[0]!.detail, /This change weakens or removes tests[\s\S]*src\/health\.test\.ts: removes an assertion/);
    assert.equal(git(w.dir, 'rev-list', '--count', 'main..HEAD'), '1', 'only the earlier test commit: nothing new was committed');
  } finally {
    w.done();
  }
});

test('S5: the person\'s own yes passes a change that weakens a test (the override is theirs)', async () => {
  const w = await weakeningRun({ action: 'approve' });
  try {
    assert.equal(w.r.kind, 'verified', JSON.stringify(w.r).slice(0, 300));
    assert.equal(w.metas.length, 1);
    assert.equal(git(w.dir, 'rev-list', '--count', 'main..HEAD'), '2');
  } finally {
    w.done();
  }
});


// F1a (REVIEW N4): a read error on an existing source file is "not shown" (not verified), not "not met".
test('N4: the checker says not met while a changed source file could not be read (it exists): not sent back, and the result says the file could not be read', async () => {
  const { dir, done } = makeRepo();
  try {
    const ui = new FakeUi(true);
    const unmet = [{ acc: 'ACC-1', met: false, reason: 'the implementation files were not provided' }, { acc: 'ACC-2', met: true, reason: 'ok' }];
    const t = setup(dir, { runs: [OK, OK], verdicts: [unmet], checkout: false, deps: { ui } });
    (t.session as unknown as { deps: { checks: PostCommitChecks } }).deps.checks.readFile = async () => undefined;
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.ok(r.kind === 'verified' || r.kind === 'committed', JSON.stringify(r).slice(0, 300));
    assert.equal(dev(t).length, 1, 'the writer was not asked to fix a verdict on a file the checker never saw');
    assert.match(r.kind === 'verified' || r.kind === 'committed' ? (r.unverified ?? '') : '', /src\/health\.ts \(could not be read\)/);
  } finally {
    done();
  }
});

test('N4: a changed file that no longer exists (deleted by the change) is not "unseen"', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, OK], verdicts: [[{ acc: 'ACC-1', met: false, reason: 'nope' }, { acc: 'ACC-2', met: true, reason: 'ok' }], [{ acc: 'ACC-1', met: true, reason: 'ok' }, { acc: 'ACC-2', met: true, reason: 'ok' }]], checkout: false });
    (t.session as unknown as { deps: { checks: PostCommitChecks } }).deps.checks.readFile = async (rel: string) => (rel === 'src/health.ts' ? 'export const attempt = 1;\n' : undefined);
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified', JSON.stringify(r).slice(0, 300));
    assert.ok(dev(t).length >= 2, 'an unmet verdict on a file that was read is still sent back');
  } finally {
    done();
  }
});

// ---- checks.ts

test('a repo profile names build and test; the checkout fills the gaps', async () => {
  const profile = '---\nrepo: acme/widget-api\nstack: node\nbuild: npm run build\ntest: \nlint: npm run lint\n---\n\n## Notes\n';
  assert.deepEqual(parseProfileCommands(profile), { build: 'npm run build', lint: 'npm run lint' });
  assert.equal(profileStem('ghe.example.test/acme/widget-api'), 'acme__widget-api');
  const got = await resolveRepoCommands({
    repo: 'ghe.example.test/acme/widget-api',
    profileDirs: ['/nowhere', '/profiles'],
    readFile: async (abs) => {
      if (abs.replace(/\\/g, '/') === '/profiles/acme__widget-api.md') return profile;
      throw new Error('ENOENT');
    },
    probe: async () => ({ buildCommand: 'npm run other', testCommand: 'npm test' }),
  });
  assert.deepEqual(got, { typecheck: 'npm run build', test: 'npm test', source: 'the repo profile and the checkout' });
  const none = await resolveRepoCommands({ profileDirs: [], probe: async () => undefined });
  assert.deepEqual(none, { source: 'the checkout' });
});

test('R1: the checker is given the criteria service list, the same as the cockpit, not a parse of its own', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, OK], deps: { criteria: async () => ({ lines: ['ACC-1: from the service', 'ACC-2: confirmed one'] }) } });
    await t.session.run({ ticketKey: 'ABC-123' });
    const v = t.sidecarCalls.find((c) => c.method === 'devagent/validate')!;
    assert.deepEqual(v.params.acceptance, ['ACC-1: from the service', 'ACC-2: confirmed one']);
  } finally {
    done();
  }
});

test('R1: a failing criteria service falls back to the ladder over the ticket text, and a ticket with none gets one criterion', async () => {
  const { dir, done } = makeRepo();
  try {
    const t = setup(dir, { runs: [OK, OK], deps: { criteria: async () => { throw new Error('jira down'); } } });
    await t.session.run({ ticketKey: 'ABC-123' });
    assert.deepEqual(t.sidecarCalls.find((c) => c.method === 'devagent/validate')!.params.acceptance, ['ACC-1: There is a health constant.', 'ACC-2: The tests pass.']);
  } finally {
    done();
  }
  const again = makeRepo();
  try {
    const t = setup(again.dir, { runs: [OK, OK], description: 'just prose, no list' });
    await t.session.run({ ticketKey: 'ABC-123' });
    assert.deepEqual(t.sidecarCalls.find((c) => c.method === 'devagent/validate')!.params.acceptance, ["ACC-1: Add a health check (the ticket's own request)"]);
  } finally {
    again.done();
  }
});

test('R1: the old parser is gone; the last fallback is one criterion, the ticket itself', () => {
  assert.deepEqual(fallbackAcceptance('Do   the  thing'), ["ACC-1: Do the thing (the ticket's own request)"]);
});

test('ProcessCheckRunner: exit code and output, a hung command is killed at the timeout, and a flood of output is drained', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-runner-'));
  try {
    const runner = new ProcessCheckRunner({ ...process.env, GH_TOKEN: 'x', JOBS_ATLASSIAN_TOKEN: 'y' });
    const node = JSON.stringify(process.execPath);
    const ok = await runner.run(`${node} -e "console.log('hello'); console.error('warn'); process.exit(3)"`, dir, 30_000);
    assert.equal(ok.code, 3);
    assert.match(ok.output, /hello/);
    assert.match(ok.output, /warn/);
    const env = await runner.run(`${node} -e "console.log(Object.keys(process.env).filter(k => /TOKEN/.test(k)).join(','))"`, dir, 30_000);
    assert.equal(env.output.trim(), '', 'token variables are not handed to the repo command');
    const hung = await runner.run(`${node} -e "setInterval(() => {}, 1000)"`, dir, 700);
    assert.equal(hung.timedOut, true);
    assert.ok(hung.ms < 10_000, `stopped in ${hung.ms} ms`);
    const flood = await runner.run(`${node} -e "const s='x'.repeat(65536); for (let i=0;i<64;i++) process.stdout.write(s); console.log('END')"`, dir, 30_000);
    assert.equal(flood.code, 0, 'a full pipe did not stall the child');
    assert.ok(flood.output.length <= 12_000 && flood.output.includes('END'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// B8b M6: the push-time consent wording. A change that touches a workflow, or carries a destructive migration the plan declared, is asked with words that name it, under a guard
// no mode answers (workflow-change-asks, destructive-db-change-asks: Enforce rules). An automatic yes is refused; the person's own yes passes.
const CONSENT_PLAN = (items: unknown[]) => ({
  async generate() {
    return { ok: true as const, text: '## Files\n- a\n## Approach\n- b\n## Criteria mapping\n- c\n## Risks\n- d\n## Test plan\n- e\n', structured: { plan: 'p', items, criteriaMapping: [], capabilities: [], risks: [] } };
  },
});
async function consentRun(items: unknown[], paths: string[], answer: { action: 'approve'; auto?: 'autonomous' }) {
  const { dir, done } = makeRepo();
  const t = setup(dir, { runs: [OK, OK, OK, OK], deps: { plan: CONSENT_PLAN(items) as never } });
  const deps = (t.session as unknown as { deps: PipelineSessionDeps }).deps;
  const base = deps.engine;
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      const r = await base.run(input);
      if (r.kind === 'applied' && !input.task?.startsWith('The code change is written and approved')) {
        for (const p of paths) {
          mkdirSync(join(dir, p, '..'), { recursive: true });
          writeFileSync(join(dir, p), 'x\n');
        }
      }
      return r.kind === 'applied' ? { ...r, files: [...r.files, ...paths.map((p) => ({ path: p, added: 1, removed: 0 }))], uncommitted: [...r.uncommitted, ...paths] } : r;
    },
  };
  const metas: { guard?: string; detail: string }[] = [];
  const ui = new FakeUi(true);
  const gateUi = Object.assign(Object.create(ui), {
    confirm: ui.confirm.bind(ui),
    confirmGate: async (_t: string, detail: string, _l: string, meta: { action: string; guard?: string }) => {
      if (meta.action === 'git-commit') {
        metas.push({ ...(meta.guard ? { guard: meta.guard } : {}), detail });
        return answer;
      }
      return { action: 'approve' as const };
    },
  });
  const r = await new PipelineSession({ ...deps, engine, ui: gateUi }).run({ ticketKey: 'ABC-123' });
  return { r, metas, dir, done };
}
const WF_ITEM = { id: 'w', criterion: 1, files: [{ path: '.github/workflows/ci.yml' }], playbook: { secrets: 'NPM_TOKEN', permissions: 'contents: read', triggers: 'pull_request on main' } };
const MIG_ITEM = { id: 'm', criterion: 1, files: [{ path: 'db/migrations/0042_drop_legacy.sql' }], playbook: { reversible: 'no', dataLoss: 'yes: the legacy_users table is dropped' } };

test('B8b M6: a workflow change is asked with its files and the playbook secrets and permissions, under a guard; an automatic yes is refused and nothing is committed', async () => {
  const w = await consentRun([WF_ITEM], ['.github/workflows/ci.yml'], { action: 'approve', auto: 'autonomous' });
  try {
    assert.equal(w.r.kind, 'uncommitted', JSON.stringify(w.r).slice(0, 300));
    assert.match(w.r.kind === 'uncommitted' ? w.r.reason : '', /workflow/);
    assert.match(w.metas[0]!.guard ?? '', /changes a GitHub workflow/);
    assert.match(w.metas[0]!.detail, /\.github\/workflows\/ci\.yml \(secrets: NPM_TOKEN; permissions: contents: read; triggers: pull_request on main\)/);
    assert.equal(git(w.dir, 'rev-list', '--count', 'main..HEAD'), '0', 'nothing was committed');
  } finally {
    w.done();
  }
});

test('B8b M6: the person\'s own yes passes a workflow change', async () => {
  const w = await consentRun([WF_ITEM], ['.github/workflows/ci.yml'], { action: 'approve' });
  try {
    assert.equal(w.r.kind, 'verified', JSON.stringify(w.r).slice(0, 300));
    assert.equal(w.metas.length, 1);
  } finally {
    w.done();
  }
});

test('B8b M6: a destructive migration is asked with its name, data-loss statement and reversibility; autonomy is refused', async () => {
  const w = await consentRun([MIG_ITEM], ['db/migrations/0042_drop_legacy.sql'], { action: 'approve', auto: 'autonomous' });
  try {
    assert.equal(w.r.kind, 'uncommitted', JSON.stringify(w.r).slice(0, 300));
    assert.match(w.metas[0]!.guard ?? '', /destructive database change/);
    assert.match(w.metas[0]!.detail, /db\/migrations\/0042_drop_legacy\.sql: data loss: yes: the legacy_users table is dropped; reversible: no/);
    assert.equal(git(w.dir, 'rev-list', '--count', 'main..HEAD'), '0');
  } finally {
    w.done();
  }
});

test('B8b M6: an ordinary change carries no consent block and no extra guard', async () => {
  const w = await consentRun([{ id: 'a', criterion: 1, files: [{ path: 'src/health.ts' }] }], [], { action: 'approve', auto: 'autonomous' });
  try {
    assert.equal(w.metas[0]?.guard, undefined);
    assert.doesNotMatch(w.metas[0]!.detail, /GitHub workflow|destructive database/);
  } finally {
    w.done();
  }
});

test('A criterion verified outside the checker after the last change is met, said as whose; one given before the change is not used', async () => {
  const run = async (at: number) => {
    const { dir, done } = makeRepo();
    const marks = new CriteriaMarks(new MemoryMarksStore());
    setCriteriaMarks(marks);
    try {
      marks.prove('ABC-123', [{ text: 'There is a health constant.' }, { text: 'The tests pass.' }], 'ACC-2', { by: 'person', who: 'you (fs)', kind: 'link', ref: 'https://ci.example.test/run/7', what: 'the whole suite passed on the CI run of this branch', checked: 'a link the person gave; attested by the person', at });
      const t = setup(dir, { runs: [OK, OK, OK, OK, OK, OK], verdicts: [[{ acc: 'ACC-1', met: true, reason: 'ok' }, { acc: 'ACC-2', met: false, reason: 'the checker cannot see the test output' }]] });
      const r = await t.session.run({ ticketKey: 'ABC-123' });
      return { r, dev: dev(t) };
    } finally {
      setCriteriaMarks(undefined);
      done();
    }
  };
  const later = await run(Date.now() + 60 * 60_000);
  assert.equal(later.r.kind, 'verified', pipelineResultText(later.r));
  assert.equal(later.dev.length, 1, 'not sent back to the writer');
  const v = (later.r as { verdicts: { acc: string; met: boolean; reason: string }[] }).verdicts.find((x) => x.acc === 'ACC-2')!;
  assert.ok(v.met);
  assert.match(v.reason, /^Verified by a person \(you \(fs\)\): the whole suite passed/);
  const stale = await run(1);
  assert.ok(stale.dev.length > 1, 'a proof older than the change is not used: the writer gets the unmet criterion');
});

test('Review A-02: an AI run proof counts by its evidence: a command that ran before the last change, or outside the checkout of this run, is not used, however recently the proof was given', async () => {
  const run = async (extra: { evidenceAt?: number; cwd?: string }) => {
    const { dir, done } = makeRepo();
    const marks = new CriteriaMarks(new MemoryMarksStore());
    setCriteriaMarks(marks);
    try {
      marks.prove('ABC-123', [{ text: 'There is a health constant.' }, { text: 'The tests pass.' }], 'ACC-2', { by: 'ai', who: 'the Dev chat (AI)', kind: 'run', ref: 'ABC-123-run1#3', what: 'the whole suite passed in the run record', checked: 'run record entry', at: Date.now() + 60 * 60_000, ...extra });
      const t = setup(dir, { runs: [OK, OK, OK, OK, OK, OK], verdicts: [[{ acc: 'ACC-1', met: true, reason: 'ok' }, { acc: 'ACC-2', met: false, reason: 'the checker cannot see the test output' }]] });
      const r = await t.session.run({ ticketKey: 'ABC-123' });
      return { r, dev: dev(t) };
    } finally {
      setCriteriaMarks(undefined);
      done();
    }
  };
  const fresh = await run({ evidenceAt: Date.now() + 60 * 60_000 });
  assert.equal(fresh.r.kind, 'verified', pipelineResultText(fresh.r));
  assert.ok((await run({ evidenceAt: 1 })).dev.length > 1, 'the command ran before the change: the proof is given again, the writer gets the criterion');
  assert.ok((await run({ evidenceAt: Date.now() + 60 * 60_000, cwd: '/somewhere/else/entirely' })).dev.length > 1, 'it ran outside the roots of this run');
});
