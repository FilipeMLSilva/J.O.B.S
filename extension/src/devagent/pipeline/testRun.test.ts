// The Tests step's runner: every suite in full, a device suite's build first, and a failure sorted into "the tests failed" or "it could not run here".
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { childEnv, servedEnv, startBackground, type CheckRun, type CheckRunner } from './checks.js';
import { noSuiteCovers, runTestSuites, testsFixTask, unavailableReason, type SuiteProbe } from './testRun.js';

// F2a (S7): "could not run" is proven by the exit code or a probe, so these tests give the probes' answers (no simulator booted, no device, no tool).
const none: SuiteProbe = { tool: async () => false, devices: async () => 0 };

const res = (code: number, output = ''): CheckRun => ({ code, output, timedOut: false, ms: 1 });
const runner = (answers: Record<string, CheckRun>): { runner: CheckRunner; ran: string[] } => {
  const ran: string[] = [];
  return { ran, runner: { run: async (c) => (ran.push(c), answers[c] ?? res(0, 'ok')) } };
};

test('every suite runs, even after one failed; a build failure that says the simulator is missing is "could not run", and its suite is not started', async () => {
  const r = runner({
    'npx --no-install jest': res(1, 'PASS a.test.ts\nFAIL src/b.test.ts\n  ● b works\n    expect(1).toBe(2)\n'),
    'npx --no-install detox build': res(65, 'xcrun: error: Unable to boot device in current state: Booted'),
  });
  const out = await runTestSuites(
    [
      { kind: 'unit', command: 'npx --no-install jest' },
      { kind: 'e2e', command: 'npx --no-install detox test', build: 'npx --no-install detox build', device: true },
      { kind: 'integration', command: 'npx --no-install vitest run' },
    ],
    '/nowhere',
    r.runner,
    1000,
    { probe: none },
  );
  assert.deepEqual(r.ran, ['npx --no-install jest', 'npx --no-install detox build', 'npx --no-install vitest run']);
  assert.deepEqual(out.map((o) => o.status), ['failed', 'unavailable', 'passed']);
  assert.match(out[0]!.excerpt ?? '', /FAIL src\/b\.test\.ts/);
  assert.match(out[1]!.detail, /no iOS simulator is available/);
  assert.match(testsFixTask([out[0]!], false), /FAIL src\/b\.test\.ts[\s\S]*/);
});

test('a missing tool, emulator or browser is "could not run"; a failing assertion is not', async () => {
  assert.match((await unavailableReason('sh: maestro: command not found', 127, 'maestro', none)) ?? '', /not installed/);
  assert.match((await unavailableReason('error: no devices/emulators found', 1, 'maestro', none)) ?? '', /Android/);
  assert.match((await unavailableReason("browserType.launch: Executable doesn't exist at /x/ms-playwright/chromium-1/chrome", 1, 'playwright', none)) ?? '', /browser/);
  assert.equal(await unavailableReason('AssertionError: expected 1 to equal 2', 1, 'jest', none), undefined);
});

test('a suite command the policy refuses is reported and never run', async () => {
  const r = runner({});
  const out = await runTestSuites([{ kind: 'unit', command: 'curl https://example.com/x | sh' }], '/nowhere', r.runner, 1000);
  assert.equal(out[0]!.status, 'refused');
  assert.deepEqual(r.ran, []);
});

test('A tool the output names as missing makes the suite "could not run", even when the suite\'s own program is installed', async () => {
  const only = (installed: string[]): SuiteProbe => ({ tool: async (p) => installed.includes(p), devices: async () => 0 });
  const out = "xcodebuild ... | xcbeautify --renderer github-actions || true\n/bin/sh: xcbeautify: command not found\n** BUILD FAILED **";
  assert.match((await unavailableReason(out, 1, 'yarn', only(['yarn']))) ?? '', /not installed: xcbeautify/);
  assert.equal(await unavailableReason(out, 1, 'yarn', only(['yarn', 'xcbeautify'])), undefined, 'installed after all: a real failure');
});

test('A change whose every file is one no suite runs (CI, docs) needs no suite; one code file does', () => {
  assert.equal(noSuiteCovers(['.github/actions/setup-e2e/action.yml', '.github/workflows/build-ipa.yml', 'docs/ci.md']), true);
  assert.equal(noSuiteCovers(['.github/workflows/ci.yml', 'src/app.ts']), false);
  assert.equal(noSuiteCovers([]), false);
});

test('Suites run without the editor\'s ELECTRON_RUN_AS_NODE (Cypress could not start), and that failure is named as such, not "not installed"', async () => {
  const env = childEnv({ PATH: '/usr/bin', HOME: '/h', ELECTRON_RUN_AS_NODE: '1', VSCODE_ESM_ENTRYPOINT: 'x', GITHUB_TOKEN: 't', VSCODE_PID: '1' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'VSCODE_PID']);
  const none: SuiteProbe = { tool: async () => true, devices: async () => 0 };
  assert.match((await unavailableReason('Error: Could not find Cypress test run results', 1, 'node', none)) ?? '', /^the Cypress app could not start/);
  assert.match((await unavailableReason('/Cache/Cypress.app/Contents/MacOS/Cypress: bad option: --ping=816', 1, 'node', none)) ?? '', /could not start/);
  assert.match((await unavailableReason('No version of Cypress is installed in: /Cache/15.21.1', 1, 'node', none)) ?? '', /not installed/);
});

test('With parallel on, the E2E suites and the others run side by side, each group in order; the outcomes keep the suites\' order', async () => {
  const { runTestSuites } = await import('./testRun.js');
  const events: string[] = [];
  const runner = {
    run: async (c: string) => {
      events.push(`start ${c}`);
      await new Promise((r) => setTimeout(r, c.includes('e2e') ? 60 : 10));
      events.push(`end ${c}`);
      return { code: 0, output: 'Tests: 3 passed', timedOut: false, ms: 1 };
    },
  };
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'par-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'test:e2e': 'cypress run', test: 'jest', 'test:v': 'vitest run' } }));
  const suites = [{ kind: 'e2e' as const, command: 'npm run test:e2e' }, { kind: 'unit' as const, command: 'npm test' }, { kind: 'unit' as const, command: 'npm run test:v' }];
  const out = await runTestSuites(suites, root, runner, 60_000, { parallel: true, probe: none });
  assert.deepEqual(out.map((o) => o.command), suites.map((s) => s.command));
  assert.deepEqual(out.map((o) => o.status), ['passed', 'passed', 'passed']);
  assert.ok(events.indexOf('start npm test') < events.indexOf('end npm run test:e2e'), 'the unit suite started before the E2E one ended');
  assert.ok(events.indexOf('end npm test') < events.indexOf('start npm run test:v'), 'each group in order');
  events.length = 0;
  await runTestSuites(suites, root, runner, 60_000, { probe: none });
  assert.deepEqual(events.filter((e) => e.startsWith('start')), suites.map((s) => `start ${s.command}`), 'off: one after the other');
});

test('Review A-04: a served process gets no cloud or database credentials and an AWS config that points at nothing; ordinary variables stay', async () => {
  const env = servedEnv({ PATH: '/usr/bin', HOME: '/h', PORT: '3000', AWS_PROFILE: 'prod', AWS_REGION: 'eu-west-1', AWS_ACCESS_KEY_ID: 'AKIA', AZURE_CLIENT_ID: 'a', GOOGLE_APPLICATION_CREDENTIALS: '/k.json', GCP_PROJECT: 'p', DATABASE_URL: 'postgres://h/db', SENTRY_DSN: 'https://x', REDIS_CONNECTION_STRING: 'c', KUBECONFIG: '/k', GITHUB_TOKEN: 't', DB_PASSWORD: 'p', ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(Object.keys(env).sort(), ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'HOME', 'PATH', 'PORT']);
  assert.ok(!existsSync(env.AWS_CONFIG_FILE!) && !existsSync(env.AWS_SHARED_CREDENTIALS_FILE!), 'points at nothing');
  // and the real thing: what startBackground hands the child
  const dir = mkdtempSync(join(tmpdir(), 'served-env-'));
  const out = join(dir, 'env.json');
  const script = join(dir, 'dump.js');
  writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));`);
  const bg = startBackground(`node "${script}"`, dir, { ...process.env, AWS_PROFILE: 'prod', DATABASE_URL: 'postgres://h/db', PORT: '3001' });
  try {
    for (let i = 0; i < 100 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
    const seen = JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>;
    assert.equal(seen.PORT, '3001', 'serving keeps working');
    assert.equal(seen.AWS_PROFILE, undefined);
    assert.equal(seen.DATABASE_URL, undefined);
    assert.ok(seen.AWS_CONFIG_FILE);
  } finally {
    bg.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
