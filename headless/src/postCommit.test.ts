// The default local path, end to end through the real sidecar: `run-ticket` with NO `jobs.dev.codeWrittenBy` setting
// (the default is the local developer) writes on the ticket branch, commits after an approval, runs the repo's own
// test command in the checkout, has a checker read the checkout read-only, and ends `verified`. The model is a
// scripted transport; git, the sidecar and the test command are real. The golden fixtures in golden.test.ts pin
// `coding-agent` because they script the hosted agent; this is the golden for the default.
//
// Also pins the checker's CLI shape (J6): cwd is the checkout, `--available-tools=view,grep,glob`, `--add-dir`.

import '../../extension/src/testEnv.js'; // J19: no tracker token from the shell
import { debugSidecarPath } from '../../extension/src/testFixtures/sidecarBin.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { FakeTicketSource } from '../../extension/src/live/fakePorts.js';
import type { TicketDto } from '../../extension/src/live/ports.js';
import { runBehaviour } from './behaviours.js';
import { loadConfig } from './config.js';
import { HeadlessHost } from './host.js';
import { CopilotCliTransport, checkerArgs, FakeModelTransport } from './transport.js';

const jobsRoot = path.resolve(__dirname, '..', '..');
const binary = debugSidecarPath(jobsRoot);

execFileSync('cargo', ['build', '--quiet', '-p', 'jobs-core'], { cwd: jobsRoot, stdio: 'pipe' });

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

const TICKET: TicketDto = {
  id: 'ABC-101',
  title: 'Add a health constant',
  description: 'Add a health constant to src/health.js.\n\nAcceptance criteria:\nACC-1: src/health.js exports ok.\nACC-2: The test suite passes.',
  repo: 'acme/widget-api',
  labels: [],
};

/** A repo on main whose own `npm test` fails until src/health.js exists (the run makes its own worktree on the ticket branch). */
function makeCheckout(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-default-local-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'dev@example.invalid');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'widget-api', private: true, scripts: { test: 'node check.js' } }, null, 2));
  fs.writeFileSync(path.join(dir, 'check.js'), "require('./src/health.js');\n");
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', '.keep'), '');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'ABC-1 seed');
  return dir;
}

test('the default local path runs to verified in the run own worktree: commit, the repo tests there, a checker that reads it; the checkout stays on main', async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-default-local-store-'));
  const repo = makeCheckout();
  const config = loadConfig({
    env: {
      JOBS_HEADLESS_STORAGEPATH: storage,
      JOBS_HEADLESS_WORKSPACEROOT: repo,
      JOBS_HEADLESS_SIDECAR: binary,
      JOBS_HEADLESS_TRANSPORT: 'fake',
      JOBS_HEADLESS_MODE: 'dev',
      JOBS_REPO: 'ghe.example.test/acme/widget-api',
      JOBS_ROUTING_REPOS: JSON.stringify([{ name: 'ghe.example.test/acme/widget-api', path: repo }]),
    },
    cwd: repo,
  });
  assert.equal(config.codeWrittenBy, undefined, 'no writer setting: the default is the local developer');
  const transport = new FakeModelTransport((prompt) => {
    if (prompt.includes('checking a change against its acceptance criteria')) {
      return JSON.stringify({ verdicts: [{ acc: 'ACC-1', met: true, reason: 'src/health.js exports ok' }, { acc: 'ACC-2', met: true, reason: 'the test run passed' }] });
    }
    if (prompt.includes('SOURCE_FILES')) return '## Technical\nsrc/health.js exports ok.\n## Non-technical\nThe app can say it is healthy.\n';
    if (prompt.includes('careful developer making a small change')) {
      return JSON.stringify({ summary: 'Add the constant', plan: ['write src/health.js'], edits: [{ path: 'src/health.js', content: 'module.exports = { ok: true };\n' }] });
    }
    return 'Add a health constant in src/health.js and make the tests pass.';
  });
  const asked: string[] = [];
  const host = await HeadlessHost.start(config, {
    transport,
    tickets: new FakeTicketSource(TICKET),
    // The test answers the two popups the way a person would; production reads them from the terminal.
    approvals: { confirm: async (title) => (asked.push(title), true) },
  });
  try {
    const result = await runBehaviour(host, 'run-ticket', ['ABC-101']);
    assert.equal(result.outcome, 'local_verified', result.text);
    assert.equal(result.exitCode, 0);
    assert.match(result.text, /verified\. Committed [0-9a-f]+ on feature\/ABC-101-add-a-health-constant/);
    assert.match(result.text, /Passed: npm test/);
    assert.match(result.text, /2 of 2 acceptance criteria met/);
    assert.match(result.text, /Nothing is pushed/);
    assert.deepEqual(asked.map((t) => t.replace(/^J\.O\.B\.S: /, '').split(' ')[0]), ['approve', 'validate', 'commit']); // Stage M: the plan, the code change, then ONE commit question
    const worktree = path.join(`${repo}-worktrees`, 'feature-ABC-101-add-a-health-constant');
    // Nothing is committed before Commit & Push, so the docs go out in the ONE commit.
    assert.equal(git(worktree, 'log', '--format=%s', 'main..HEAD'), 'ABC-101 Add a health constant');
    // Where a repository has no documentation the run asks nothing and writes none (a documentation ticket is offered instead).
    assert.doesNotMatch(git(worktree, 'show', '--stat', '--format=', 'HEAD'), /docs\//);
    assert.doesNotMatch(result.text, /Docs for the touched files were updated/);
    assert.equal(git(worktree, 'status', '--porcelain'), '');
    // The person's checkout is exactly as it was: on main, clean, no commit.
    assert.equal(git(repo, 'branch', '--show-current'), 'main');
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.equal(git(repo, 'log', '--format=%s', 'main'), 'ABC-1 seed');
    // The checker was asked once, with the checkout (no files pasted into the prompt).
    const checker = transport.options.findIndex((o) => o?.checkout);
    assert.ok(checker >= 0, 'a checker call carried the checkout');
    assert.equal(fs.realpathSync(transport.options[checker]!.checkout!.cwd), fs.realpathSync(worktree), 'the checker reads the worktree');
    assert.ok(!transport.prompts[checker]!.includes('module.exports'), 'the file is read by the checker, not pasted');
    // A repo with no remote and no PR: nothing was pushed or opened.
    assert.equal(git(repo, 'remote').trim(), '');
  } finally {
    host.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(`${repo}-worktrees`, { recursive: true, force: true });
  }
});

test('jobs.checks.repos is what a headless run runs, not a guessed suite', async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-configured-store-'));
  const repo = makeCheckout();
  const config = loadConfig({
    env: {
      JOBS_HEADLESS_STORAGEPATH: storage,
      JOBS_HEADLESS_WORKSPACEROOT: repo,
      JOBS_HEADLESS_SIDECAR: binary,
      JOBS_HEADLESS_TRANSPORT: 'fake',
      JOBS_HEADLESS_MODE: 'dev',
      JOBS_REPO: 'ghe.example.test/acme/widget-api',
      JOBS_CHECKS_REPOS: JSON.stringify({ 'acme/widget-api': { tests: [{ kind: 'unit', command: 'npm run test' }] } }),
      JOBS_ROUTING_REPOS: JSON.stringify([{ name: 'ghe.example.test/acme/widget-api', path: repo }]),
    },
    cwd: repo,
  });
  const transport = new FakeModelTransport((prompt) => {
    if (prompt.includes('checking a change against its acceptance criteria')) {
      return JSON.stringify({ verdicts: [{ acc: 'ACC-1', met: true, reason: 'ok' }, { acc: 'ACC-2', met: true, reason: 'ok' }] });
    }
    if (prompt.includes('careful developer making a small change')) {
      return JSON.stringify({ summary: 'Add the constant', plan: ['write src/health.js'], edits: [{ path: 'src/health.js', content: 'module.exports = { ok: true };\n' }] });
    }
    return 'Add a health constant in src/health.js and make the tests pass.';
  });
  const host = await HeadlessHost.start(config, { transport, tickets: new FakeTicketSource(TICKET), approvals: { confirm: async () => true } });
  try {
    const result = await runBehaviour(host, 'run-ticket', ['ABC-101']);
    const trace = fs.readFileSync(path.join(storage, 'headless-trace.log'), 'utf8');
    assert.match(trace, /tests unit: npm run test/, result.text);
    assert.doesNotMatch(trace, /tests \w+: npm test\b/);
  } finally {
    host.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(`${repo}-worktrees`, { recursive: true, force: true });
  }
});

test('J6: the checker is started in the checkout with view, grep and glob only, and the checkout through --add-dir', async () => {
  assert.deepEqual(checkerArgs({ cwd: '/w/api', addDirs: ['/w/lib'] }, 'm1'), [
    '-s', '--no-ask-user', '--available-tools=view,grep,glob', '--add-dir', '/w/api', '--add-dir', '/w/lib', '--model', 'm1',
  ]);
  assert.deepEqual(checkerArgs({ cwd: '/w/api', addDirs: ['/w/api'] }), ['-s', '--no-ask-user', '--available-tools=view,grep,glob', '--add-dir', '/w/api']);
  assert.ok(!checkerArgs({ cwd: '/w/api' }).some((a) => a.startsWith('--allow-tool') || /shell|bash|edit|write/.test(a)), 'no shell, no edit');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-checker-'));
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-checkout-'));
  try {
    const script = path.join(dir, 'fake-copilot.js');
    fs.writeFileSync(script, "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),prompt:s}))})");
    const transport = new CopilotCliTransport({ command: process.execPath, commandArgs: [script], cwd: dir });
    const seen = JSON.parse(await transport.complete('judge', { checkout: { cwd: checkout, addDirs: [] } })) as { args: string[]; cwd: string };
    assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(checkout), 'the checker runs in the checkout');
    assert.deepEqual(seen.args, ['-s', '--no-ask-user', '--available-tools=view,grep,glob', '--add-dir', checkout]);
    const plain = JSON.parse(await transport.complete('text only')) as { args: string[]; cwd: string };
    assert.deepEqual(plain.args, ['-s', '--no-ask-user', '--available-tools=none_such_tool'], 'a text-only call is unchanged (J16)');
    assert.equal(fs.realpathSync(plain.cwd), fs.realpathSync(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});
