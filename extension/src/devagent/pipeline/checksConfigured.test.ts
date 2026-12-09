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

test('run: a timeout is a failure that says so', async () => {
  const { runner } = fakeRunner({ pytest: { code: null, output: '', timedOut: true, ms: 5 } });
  const r = await runConfiguredChecks({ source: 'x', configured: true, suites: [{ kind: 'unit', command: 'pytest' }] }, '/repo', runner, 2000);
  assert.equal(r.ok, false);
  assert.match(r.failure!.detail, /did not finish within 2 s/);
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

test('A profile build that runs eslint runs as lint; a test script that passes -u is said; the writer gets the failing suite, not the tail', async () => {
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
    const { runner, ran } = fakeRunner({ 'yarn test:ci': { code: 1, output: failing, timedOut: false, ms: 1 } });
    const cmds: RepoCommands = { source: 'the repo profile', typecheck: 'npx eslint src/ --ext=.ts,.tsx', test: 'yarn test:ci' };
    const r = await runConfiguredChecks(cmds, root, runner, 1000);
    assert.deepEqual(ran, ['npx eslint src/ --ext=.ts,.tsx', 'yarn test:ci']);
    assert.match(r.summary.join(' | '), /^lint `npx eslint src\/ --ext=\.ts,\.tsx`: passed \| test `yarn test:ci` runs the script 'test:ci', which passes -u, so a snapshot mismatch cannot fail it/);
    assert.equal(r.failure?.label, 'test');
    const d = r.failure!.detail;
    assert.match(d, /FAIL src\/containers\/acme-app\/FeatureScreen\.spec\.tsx\n  ● FeatureScreen › polls only when focused\n\n    Cannot find module '\.\.\/OtherScreen'/);
    assert.match(d, /The end of the run:\n[\s\S]*Test Suites: 1 failed, 400 passed, 401 total$/);
    assert.ok(d.length < 7000, String(d.length));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
