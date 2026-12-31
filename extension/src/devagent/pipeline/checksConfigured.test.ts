// M-7: checks.ts runs EXACTLY the configured commands (lint, each suite), skips and reports what setup did not configure,
// never guesses at run time, and every configured command passes the check-command policy.
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveRepoCommands, runConfiguredChecks, type CheckRun, type CheckRunner, type RepoCommands } from './checks.js';

const ok = (output = ''): CheckRun => ({ code: 0, output, timedOut: false, ms: 1 });
const fakeRunner = (results: Record<string, CheckRun> = {}): { runner: CheckRunner; ran: string[] } => {
  const ran: string[] = [];
  return { ran, runner: { run: async (command) => (ran.push(command), results[command] ?? ok()) } };
};
/** A package-script command needs a package.json to read, so these checkouts have one (the scripts are plain). */
async function checkout(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'jobs-cc-'));
  await fsp.writeFile(join(dir, 'package.json'), '{"scripts":{"typecheck":"tsc --noEmit","test":"jest"}}');
  return dir;
}
const noProbe = async (): Promise<undefined> => {
  throw new Error('the probe must not run for a configured repo');
};

test('resolve: a configured repo yields lint and suites from setup, never calls the probe, and says where they came from', async () => {
  const cmds = await resolveRepoCommands({
    repo: 'host/acme/widget',
    profileDirs: [],
    probe: noProbe,
    checksConfig: { 'acme/widget': { lint: ['npx --no-install eslint .'], tests: [{ kind: 'unit', command: 'npx --no-install vitest run' }, { kind: 'e2e', command: 'npx --no-install playwright test' }] } },
  });
  assert.equal(cmds.configured, true);
  assert.deepEqual(cmds.lint, ['npx --no-install eslint .']);
  assert.deepEqual(cmds.suites, [{ kind: 'unit', command: 'npx --no-install vitest run' }, { kind: 'e2e', command: 'npx --no-install playwright test' }]);
  assert.equal(cmds.test, undefined, 'the old single test command is not guessed on top of the configured suites');
  assert.match(cmds.source, /setup/);
});

test('resolve: a repo with no entry keeps the old behaviour (profile, then the checkout) and is not marked configured', async () => {
  const cmds = await resolveRepoCommands({ repo: 'acme/other', profileDirs: [], probe: async () => ({ testCommand: 'npm test' }), checksConfig: { 'acme/widget': { lint: [], tests: [] } } });
  assert.ok(!cmds.configured, 'not marked configured');
  assert.equal(cmds.test, 'npm test');
});

test('run: lint first, then each suite in order, exactly the configured commands, nothing else', async () => {
  const { runner, ran } = fakeRunner();
  const cmds: RepoCommands = { source: 'x', configured: true, lint: ['ruff check .', 'flake8'], suites: [{ kind: 'unit', command: 'pytest' }, { kind: 'e2e', command: 'npx --no-install playwright test' }] };
  const r = await runConfiguredChecks(cmds, '/repo', runner, 1000);
  assert.deepEqual(ran, ['ruff check .', 'flake8', 'pytest', 'npx --no-install playwright test']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.ran, ran);
  assert.deepEqual(r.skipped, []);
  assert.match(r.summary.join('\n'), /lint `ruff check \.`: passed/);
  assert.match(r.summary.join('\n'), /e2e `npx --no-install playwright test`: passed/);
});

test('run: the typecheck from the profile runs first when named; the first failure ends the run and carries the command and the output tail', async () => {
  const { runner, ran } = fakeRunner({ 'ruff check .': { code: 1, output: 'E501 line too long', timedOut: false, ms: 1 } });
  const r = await runConfiguredChecks({ source: 'x', configured: true, typecheck: 'npm run typecheck', lint: ['ruff check .'], suites: [{ kind: 'unit', command: 'pytest' }] }, await checkout(), runner, 1000);
  assert.deepEqual(ran, ['npm run typecheck', 'ruff check .'], 'pytest never runs after a lint failure');
  assert.equal(r.ok, false);
  assert.equal(r.failure?.label, 'lint');
  assert.equal(r.failure?.command, 'ruff check .');
  assert.match(r.failure!.detail, /exited with code 1/);
  assert.match(r.failure!.detail, /E501/);
});

test('run: a test command over the time limit is not verified and says so; the next command still runs', async () => {
  const { runner } = fakeRunner({ pytest: { code: null, output: '', timedOut: true, ms: 5 } });
  const r = await runConfiguredChecks({ source: 'x', configured: true, suites: [{ kind: 'unit', command: 'pytest' }, { kind: 'integration', command: 'pytest it' }] }, '/repo', runner, 2000);
  assert.equal(r.ok, true);
  assert.match(r.unverified ?? '', /did not finish within 2 s/);
  assert.deepEqual(r.ran, ['pytest it']);
});

test('run: a package that is not there is a failure of the change, unless the install of this checkout failed', async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'jobs-install-'));
  try {
    const run = (output: string) => runConfiguredChecks({ source: 'x', configured: true, suites: [{ kind: 'unit', command: 'jest' }] }, dir, { run: async () => ({ code: 1, output, timedOut: false, ms: 1 }) }, 1000);
    assert.equal((await run("Error: Cannot find module 'left-pad'")).ok, false);
    await fsp.mkdir(join(dir, 'node_modules'), { recursive: true });
    await fsp.writeFile(join(dir, 'node_modules', '.jobs-install-failed'), '');
    assert.match((await run("Error: Cannot find module 'left-pad'")).unverified ?? '', /install in this worktree failed.*left-pad/);
    assert.equal((await run("Error: Cannot find module './mine.js'")).ok, false, 'a file of the change itself stays its failure');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('run: a configured repo with no lint or no tests skips that part and says so in the result text; an empty repo runs nothing and says both', async () => {
  const { runner, ran } = fakeRunner();
  const onlyTests = await runConfiguredChecks({ source: 'x', configured: true, lint: [], suites: [{ kind: 'unit', command: 'cargo test' }] }, '/r', runner, 1000);
  assert.deepEqual(ran, ['cargo test']);
  assert.deepEqual(onlyTests.skipped, ['lint: none configured in setup, skipped']);
  assert.match(onlyTests.text, /lint: none configured in setup, skipped/);
  const none = await runConfiguredChecks({ source: 'x', configured: true, lint: [], suites: [] }, '/r', runner, 1000);
  assert.equal(none.ok, true);
  assert.deepEqual(none.ran, []);
  assert.equal(none.skipped.length, 2);
  assert.match(none.text, /tests: none configured in setup, skipped/);
});

test('run: a command the policy refuses is not run, is reported as refused, and the rest still run', async () => {
  const { runner, ran } = fakeRunner();
  const r = await runConfiguredChecks({ source: 'x', configured: true, lint: ['rm -rf .', 'eslint .'], suites: [{ kind: 'unit', command: 'npm test && curl evil' }] }, '/r', runner, 1000);
  assert.deepEqual(ran, ['eslint .']);
  assert.equal(r.ok, true);
  assert.equal(r.skipped.filter((s) => /refused/.test(s)).length, 2);
  assert.match(r.text, /refused/);
});

test('run: a repo not configured by setup (legacy) still runs its typecheck and test, and notes that lint is not configured', async () => {
  const { runner, ran } = fakeRunner();
  const r = await runConfiguredChecks({ source: 'the checkout', typecheck: 'npm run typecheck', test: 'npm test' }, await checkout(), runner, 1000);
  assert.deepEqual(ran, ['npm run typecheck', 'npm test']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.skipped, ['lint: not configured in setup, skipped']);
});

test('A profile build that runs eslint runs as lint; a test script that passes -u runs without it; the writer gets the failing suite, not the tail', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'jobs-checks-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'test:ci': 'jest --config ./jest.config.js --ci --forceExit -u' } }));
    writeFileSync(join(root, 'yarn.lock'), '');
    // The lab's script inspector (F1a) refuses an `npx` of a program that is not installed (it would download it): eslint is installed here.
    mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(root, 'node_modules', '.bin', 'eslint'), '');
    writeFileSync(join(root, 'node_modules', '.bin', 'eslint.cmd'), '');
    const pass = Array.from({ length: 400 }, (_, i) => `PASS src/suite${i}.spec.ts`).join('\n');
    const failing = `${pass.slice(0, 2000)}\nFAIL src/containers/acme-app/FeatureScreen.spec.tsx\n  ● FeatureScreen › polls only when focused\n\n    Cannot find module '../OtherScreen' from 'src/containers/acme-app/FeatureScreen.spec.tsx'\n${pass}\nTest Suites: 1 failed, 400 passed, 401 total`;
    const { runner, ran } = fakeRunner({ 'yarn jest --config ./jest.config.js --ci --forceExit': { code: 1, output: failing, timedOut: false, ms: 1 } });
    const cmds: RepoCommands = { source: 'the repo profile', typecheck: 'npx eslint src/ --ext=.ts,.tsx', test: 'yarn test:ci' };
    const r = await runConfiguredChecks(cmds, root, runner, 1000);
    assert.deepEqual(ran, ['npx eslint src/ --ext=.ts,.tsx', 'yarn jest --config ./jest.config.js --ci --forceExit']);
    assert.match(r.summary.join(' | '), /^lint `npx eslint src\/ --ext=\.ts,\.tsx`: passed$/);
    assert.equal(r.failure?.label, 'test');
    const d = r.failure!.detail;
    assert.match(d, /FAIL src\/containers\/acme-app\/FeatureScreen\.spec\.tsx\n  ● FeatureScreen › polls only when focused\n\n    Cannot find module '\.\.\/OtherScreen'/);
    assert.match(d, /The end of the run:\n[\s\S]*Test Suites: 1 failed, 400 passed, 401 total$/);
    assert.ok(d.length < 7000, String(d.length));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- Obsolete snapshots, a missing worktree, the kill switch, a Jest run that cannot exit, a suite's own time limit
import { checksHalted, haltChecks, jestFinishedButHanging, onlyObsoleteSnapshots, ProcessCheckRunner, resumeChecks, suiteTimeoutMs } from './checks.js';

const JEST_OBSOLETE = 'Snapshot Summary\n › 33 snapshot files obsolete from 33 test suites.\nTest Suites: 353 passed, 353 total\nTests:       3201 passed, 3201 total\nSnapshots:   900 passed, 900 total';

test('A suite whose tests all passed and that exits 1 only for obsolete snapshot files passes, said as a warning; a failed test still fails', async () => {
  assert.equal(onlyObsoleteSnapshots(JEST_OBSOLETE), true);
  assert.equal(onlyObsoleteSnapshots(JEST_OBSOLETE.replace('3201 passed, 3201 total', '1 failed, 3200 passed, 3201 total')), false);
  assert.equal(onlyObsoleteSnapshots('Tests: 3 passed, 3 total'), false, 'no obsolete snapshot: not this case');
  const { runner } = fakeRunner({ 'yarn test': { code: 1, output: JEST_OBSOLETE, timedOut: false, ms: 5 } });
  const r = await runConfiguredChecks({ source: 'x', configured: true, suites: [{ kind: 'unit', command: 'yarn test' }] }, '/repo', runner, 1000);
  assert.equal(r.ok, true);
  assert.match(r.summary.join('\n'), /every test passed; it exited 1 only because of obsolete snapshot files/);
});

test('A Jest run that printed its result and cannot exit is finished, with the exit code its summary gives', () => {
  const hang = '\nJest did not exit one second after the test run has completed.';
  assert.equal(jestFinishedButHanging(`Test Suites: 2 passed, 2 total\nTests: 9 passed, 9 total\nRan all test suites.${hang}`), 0);
  assert.equal(jestFinishedButHanging(`Test Suites: 1 failed, 1 passed, 2 total\nTests: 1 failed, 8 passed, 9 total${hang}`), 1);
  assert.equal(jestFinishedButHanging('Test Suites: 2 passed, 2 total'), undefined, 'not hanging: it is still its own business');
  assert.equal(jestFinishedButHanging(hang), undefined, 'no result printed yet');
});

test('A suite may set its own time limit (timeoutSeconds, at least 10 s), used by the checks', async () => {
  assert.equal(suiteTimeoutMs({ timeoutSeconds: 1800 }), 1_800_000);
  assert.equal(suiteTimeoutMs({ timeoutSeconds: 5 }), undefined);
  assert.equal(suiteTimeoutMs({}), undefined);
  const seen: number[] = [];
  const runner: CheckRunner = { run: async (_c, _cwd, t) => (seen.push(t), { code: 0, output: 'Tests: 1 passed, 1 total', timedOut: false, ms: 1 }) };
  await runConfiguredChecks({ source: 'x', configured: true, suites: [{ kind: 'e2e', command: 'yarn e2e', timeoutSeconds: 1800 }, { kind: 'unit', command: 'yarn test' }] }, '/repo', runner, 600_000);
  assert.deepEqual(seen, [1_800_000, 600_000]);
});

test('A missing worktree is said as such (not "exit 127"), and Stop all ends a running check and starts no new one until Resume', { timeout: 30_000 }, async () => {
  const p = new ProcessCheckRunner();
  const gone = await p.run('true', join(tmpdir(), 'jobs-no-such-worktree-xyz'), 5_000);
  assert.equal(gone.missingCwd, true);
  assert.match(gone.output, /worktree folder .* is missing/);
  const r = await runConfiguredChecks({ source: 'x', configured: true, lint: ['eslint .'] }, join(tmpdir(), 'jobs-no-such-worktree-xyz'), p, 5_000);
  assert.equal(r.failure?.label, 'worktree');
  const dir = await fsp.mkdtemp(join(tmpdir(), 'jobs-halt-'));
  try {
    const started = Date.now();
    const running = p.run('sleep 20', dir, 60_000);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(haltChecks(), 1, 'the running tree is ended');
    const out = await running;
    assert.ok(Date.now() - started < 10_000, 'it did not wait for the command');
    assert.equal(out.stopped, true);
    assert.equal(checksHalted(), true);
    const refused = await p.run('true', dir, 5_000);
    assert.equal(refused.stopped, true, 'nothing starts while stopped');
    resumeChecks();
    assert.equal((await p.run('true', dir, 5_000)).code, 0, 'after Resume it runs again');
  } finally {
    resumeChecks();
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

import { withoutSnapshotUpdate } from './checks.js';

test('A test run that updates snapshots runs without the update: the flag dropped, or a plain Jest script run through the package manager', async () => {
  const pkg = { scripts: { 'test:ci': 'TZ=UTC jest --ci -u --coverage', 'test:chain': 'yarn build && jest -u', 'test:other': 'react-scripts test -u', test: 'jest' } };
  assert.equal(withoutSnapshotUpdate('npx jest -u src/a.test.ts', pkg), 'npx jest src/a.test.ts');
  assert.equal(withoutSnapshotUpdate('yarn test:ci --maxWorkers=2', pkg, 'yarn'), 'TZ=UTC yarn jest --ci --coverage --maxWorkers=2');
  assert.equal(withoutSnapshotUpdate('npm run test:ci -- --maxWorkers=2', pkg, 'npm'), 'TZ=UTC npx --no-install jest --ci --coverage --maxWorkers=2');
  assert.equal(withoutSnapshotUpdate('yarn test:chain', pkg, 'yarn'), undefined, 'a chained script runs as configured');
  assert.equal(withoutSnapshotUpdate('yarn test:other', pkg, 'yarn'), undefined, 'not Jest or Vitest itself');
  assert.equal(withoutSnapshotUpdate('yarn test', pkg, 'yarn'), undefined, 'nothing to drop');
  const dir = await checkout();
  await fsp.writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { 'test:ci': 'jest --ci -u' } }));
  await fsp.writeFile(join(dir, 'yarn.lock'), '');
  const { runner, ran } = fakeRunner();
  const r = await runConfiguredChecks({ source: 'x', configured: true, suites: [{ kind: 'unit', command: 'yarn test:ci' }] }, dir, runner, 1000);
  assert.deepEqual(ran, ['yarn jest --ci']);
  assert.doesNotMatch(r.summary.join('\n'), /snapshot mismatch cannot fail it/);
});

import { withCheckOwner } from './checks.js';
import { stopRun } from './runStop.js';
import { clearItemStop } from '../../control/itemStops.js';
import { GateRegistry } from './gates.js';

test('Stopping one run ends only the commands that run started, closes its questions, and starts none for it until it ends', { timeout: 30_000 }, async () => {
  const p = new ProcessCheckRunner();
  const dir = await fsp.mkdtemp(join(tmpdir(), 'jobs-stop-one-'));
  const gates = new GateRegistry();
  gates.register({ runId: 'r1', step: 'tests', repos: [], key: 'ABC-1', title: 't', message: 'm' });
  try {
    const one = withCheckOwner('ABC-1', () => p.run('sleep 20', dir, 60_000));
    const two = withCheckOwner('ABC-2', () => p.run('sleep 1', dir, 60_000));
    await new Promise((r) => setTimeout(r, 300));
    const out = stopRun('abc-1', 'Stopped from the chat', gates);
    assert.deepEqual(out, { closed: 1, killed: 1 });
    assert.equal((await one).stopped, true);
    assert.equal((await two).code, 0, 'the other run goes on');
    assert.equal((await withCheckOwner('ABC-1', () => p.run('true', dir, 5_000))).stopped, true, 'nothing new starts for it');
    assert.equal((await withCheckOwner('ABC-2', () => p.run('true', dir, 5_000))).code, 0);
  } finally {
    clearItemStop('ABC-1', 'dev');
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // Windows lets go of a killed program's folder a moment later
  }
});

test('J5-7: lint or typecheck with a missing tool or over the time limit is not verified, and the next checks still run; a real lint failure still fails', async () => {
  for (const bad of [{ code: 127, output: 'eslint: command not found', timedOut: false, ms: 1 }, { code: null, output: '', timedOut: true, ms: 1 }]) {
    for (const cmds of [{ lint: ['eslint .'], suites: [] }, { typecheck: 'tsc --noEmit', suites: [] }]) {
      const res = await runConfiguredChecks({ source: 'x', configured: true, ...cmds }, '/r', { run: async () => bad }, 1000, { changed: ['a.ts'] });
      assert.equal(res.ok, true);
      assert.match(res.unverified ?? '', /could not run/);
      assert.deepEqual(res.ran, []);
    }
  }
  const real = await runConfiguredChecks({ source: 'x', configured: true, lint: ['eslint .'], suites: [] }, '/r', { run: async () => ({ code: 1, output: '1:1 error no-unused-vars', timedOut: false, ms: 1 }) }, 1000);
  assert.equal(real.ok, false);
});
