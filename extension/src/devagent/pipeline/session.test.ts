// J4/J5/J8 (Stage F, F4): the pipeline's local writer against REAL git in temp repositories, with real hooks.
// The engine is a stand-in that writes files the way the E2 engine's apply step does; everything after it
// (branch guard, approval popup, `git add -A` + `git commit`, hooks, files_changed) is the production code.

import { ticketHash, type RunMemo, type RunMemory } from './runMemory.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DevAgentInput, DevAgentResult } from '../engine.js';
import { FakeUi } from '../fakePorts.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { checkTicketBranch } from './branchGuard.js';
import { PipelineGit, pipelineGitRefusal } from './gitOps.js';
import { renderCommitMessage } from './messages.js';
import { PipelineSession, pipelineResultText, stopNeedsYou, type PipelineSettings } from './session.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

const STORAGE = mkdtempSync(join(tmpdir(), 'jobs-f4-storage-'));
const DEFAULT_SETTINGS: PipelineSettings = { commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A temp repository on `main` with one commit, as `widget-app`. Hooks are added by the test. */
function makeRepo(opts: { autocrlf?: boolean } = {}): { dir: string; done: () => void } {
  const { dir } = cloneWorld('jobs-f4-widget-app-', `f4:${JSON.stringify(opts)}`, (dir) => {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'dev@example.invalid');
    git(dir, 'config', 'user.name', 'Dev');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'core.autocrlf', opts.autocrlf ? 'true' : 'false');
    writeFileSync(join(dir, 'README.md'), 'widget-app\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
    return { dir };
  });
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function hook(dir: string, name: string, script: string): void {
  mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
  const path = join(dir, '.git', 'hooks', name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

type Written = { path: string; content: string }[];

/** Stands in for the E2 engine: writes `files` into the repo and answers the way its apply step does. */
function writer(dir: string, files: Written, extra: Partial<Extract<DevAgentResult, { kind: 'applied' }>> = {}) {
  const calls: DevAgentInput[] = [];
  return {
    calls,
    engine: {
      async run(input: DevAgentInput): Promise<DevAgentResult> {
        calls.push(input);
        // The Tests step asks the writer for tests; this stand-in has none to add.
        if (input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'already covered' };
        for (const f of files) {
          mkdirSync(join(dir, ...f.path.split('/').slice(0, -1)), { recursive: true });
          writeFileSync(join(dir, ...f.path.split('/')), f.content);
        }
        return { kind: 'applied', summary: 'Add a health check', files: files.map((f) => ({ path: f.path, added: 1, removed: 0 })), uncommitted: files.map((f) => f.path), ...extra };
      },
    },
  };
}

function session(dir: string, engine: { run(i: DevAgentInput): Promise<DevAgentResult> }, opts: { confirm?: boolean; title?: string; settings?: PipelineSettings; by?: Record<string, boolean>; extra?: Partial<ConstructorParameters<typeof PipelineSession>[0]> } = {}) {
  const ui = new FakeUi(opts.confirm ?? true);
  Object.assign(ui.by, opts.by ?? {});
  const sidecarCalls: { method: string; params: Record<string, unknown> }[] = [];
  const s = new PipelineSession({
    engine,
    git: new PipelineGit(new NodeCommandRunner(), dir),
    tickets: { getTicket: async (id) => ({ id, title: opts.title ?? 'Add a health check', description: 'd', repo: 'acme/widget-app', labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        sidecarCalls.push({ method, params: params as Record<string, unknown> });
        if (method === 'adhoc/branchName') return { branch: 'feature/ABC-123-add-a-health-check' } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        if (method === 'devagent/commitFailed') return { incidentReport: '<storage>/incident-reports/devagent-commit.md' } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: STORAGE,
    ui,
    settings: () => opts.settings ?? DEFAULT_SETTINGS,
    trace: () => undefined,
    ...(opts.extra ?? {}),
  });
  return { s, ui, sidecarCalls };
}

const HEALTH: Written = [{ path: 'src/health.ts', content: 'export const ok = true;\n' }];

test('a run that starts on the default branch gets a ticket branch from it, and main is never committed to', async () => {
  const { dir, done } = makeRepo();
  try {
    const mainBefore = git(dir, 'rev-parse', 'main');
    const w = writer(dir, HEALTH);
    const { s, ui } = session(dir, w.engine);
    const r = await s.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'committed');
    assert.equal(git(dir, 'branch', '--show-current'), 'feature/ABC-123-add-a-health-check');
    assert.equal(git(dir, 'rev-parse', 'main'), mainBefore, 'main has no new commit');
    assert.equal(w.calls.filter((x) => !x.task).length, 1, 'one development pass');
    assert.equal(w.calls.filter((x) => x.task?.startsWith('The code change is written and approved')).length, 1, 'one tests pass');
    // The plan, the validation and ONE commit question, in that order; nothing was committed before the last.
    assert.deepEqual(ui.confirms.map((q) => q.action), ['plan-approve', 'validate', 'git-commit']);
  } finally {
    done();
  }
});

test('a detached HEAD is refused', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'checkout', '-q', '--detach');
    const g = new PipelineGit(new NodeCommandRunner(), dir);
    assert.deepEqual(await g.currentBranch(), { kind: 'detached' });
    const check = await checkTicketBranch(g);
    assert.equal(check.ok, false);
    assert.match(check.ok ? '' : check.reason, /detached HEAD/);
    const { s } = session(dir, writer(dir, HEALTH).engine);
    assert.equal((await s.run({ ticketKey: 'ABC-123' })).kind, 'refused');
  } finally {
    done();
  }
});

test('the default branch is found from origin/HEAD too, not only by its conventional name', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'branch', '-m', 'main', 'trunk-x'); // not a conventional name
    git(dir, 'update-ref', 'refs/remotes/origin/trunk-x', 'HEAD');
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk-x');
    const g = new PipelineGit(new NodeCommandRunner(), dir);
    assert.equal(await g.defaultBranch(), 'trunk-x');
    const check = await checkTicketBranch(g);
    assert.equal(check.ok, false);
    assert.match(check.ok ? '' : check.reason, /default branch \(trunk-x\)/);
  } finally {
    done();
  }
});

test('on the upper-case ticket branch the commit lands there with the message `<KEY>-<n> <headline>`', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    const w = writer(dir, HEALTH);
    const { s, ui } = session(dir, w.engine);
    const r = await s.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'committed', JSON.stringify(r));
    if (r.kind !== 'committed') return;
    assert.equal(r.branch, 'feature/ABC-123-add-a-health-check');
    assert.equal(r.message, 'ABC-123 Add a health check');
    assert.equal(git(dir, 'log', '-1', '--format=%s'), 'ABC-123 Add a health check');
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/ABC-123-add-a-health-check');
    assert.equal(git(dir, 'status', '--porcelain'), '', 'the tree is clean: nothing carries into the next ticket');
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'main'), 'main');
    assert.equal(git(dir, 'rev-list', '--count', 'main'), '1', 'main is untouched');
    assert.deepEqual(r.filesChanged, ['src/health.ts']);
    // The popup named the branch, the exact message and the files, and said hooks run and nothing is pushed.
    const q = ui.asked('git-commit');
    assert.equal(q.length, 1);
    assert.match(q[0]!.title, /commit 1 file in 1 repo \(feature\/ABC-123-add-a-health-check\)/);
    assert.match(q[0]!.detail, /ABC-123 Add a health check/);
    assert.match(q[0]!.detail, /src\/health\.ts/);
    assert.match(q[0]!.detail, /hooks run/);
    assert.match(pipelineResultText(r), /Nothing is pushed/);
  } finally {
    done();
  }
});

test('a hook that rejects the commit fails the step with the hook\'s own message, writes a breakage report, and keeps the work uncommitted', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    hook(dir, 'pre-commit', 'echo "pre-commit: lint failed in src/health.ts (rule no-widgets)" >&2\nexit 1');
    const w = writer(dir, HEALTH);
    const { s, sidecarCalls } = session(dir, w.engine);
    const r = await s.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'commit_failed', JSON.stringify(r));
    if (r.kind !== 'commit_failed') return;
    assert.match(r.hook, /pre-commit: lint failed in src\/health\.ts \(rule no-widgets\)/);
    assert.equal(r.incidentReport, '<storage>/incident-reports/devagent-commit.md');
    // A hook that rejects sends the work back to Development (bounded), so the hook runs again after each fix; the report is written each time.
    assert.ok(sidecarCalls.filter((c) => c.method === 'devagent/commitFailed').every((c) => c.params.storagePath === STORAGE));
    assert.equal(w.calls.filter((x) => x.task?.includes('commit hook rejected')).length, 3, 'three fix rounds, then it stops');
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1', 'no commit was made');
    assert.match(git(dir, 'status', '--porcelain', '-uall'), /src\/health\.ts/, 'the work is still there for a retry');
    assert.match(pipelineResultText(r), /pre-commit: lint failed/);
  } finally {
    done();
  }
});

test('the repo\'s commit-msg hook accepts the default message and rejects one without the key, with its message shown', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    hook(dir, 'commit-msg', 'grep -Eq "^[A-Z][A-Z0-9_]*-[0-9]+ " "$1" || { echo "commit-msg: message must start with <KEY>-<n> <text>" >&2; exit 1; }');
    const bad = session(dir, writer(dir, HEALTH).engine, { settings: { ...DEFAULT_SETTINGS, commitMessage: '{headline}' } });
    const rejected = await bad.s.run({ ticketKey: 'ABC-123' });
    assert.equal(rejected.kind, 'commit_failed');
    assert.match(rejected.kind === 'commit_failed' ? rejected.hook : '', /message must start with <KEY>-<n> <text>/);
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1');

    const good = session(dir, writer(dir, HEALTH).engine);
    const committed = await good.s.run({ ticketKey: 'ABC-123' });
    assert.equal(committed.kind, 'committed', JSON.stringify(committed));
    assert.equal(git(dir, 'log', '-1', '--format=%s'), 'ABC-123 Add a health check');
  } finally {
    done();
  }
});

test('a declined popup, a probable secret and an empty tree each leave the work uncommitted', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    const declined = await session(dir, writer(dir, HEALTH).engine, { by: { 'git-commit': false } }).s.run({ ticketKey: 'ABC-123' });
    assert.equal(declined.kind, 'uncommitted');
    // declining the PLAN writes nothing at all (the code change is declined later, and stays in the worktree)
    const noPlan = await session(dir, writer(dir, [{ path: 'src/other.ts', content: 'x\n' }]).engine, { by: { 'plan-approve': false } }).s.run({ ticketKey: 'ABC-123' });
    assert.equal(noPlan.kind, 'uncommitted');
    assert.match(noPlan.kind === 'uncommitted' ? noPlan.reason : '', /declined the plan/);
    assert.doesNotMatch(git(dir, 'status', '--porcelain', '-uall'), /other\.ts/);
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1');
    assert.match(git(dir, 'status', '--porcelain', '-uall'), /src\/health\.ts/);

    const secret = session(dir, writer(dir, HEALTH, { secrets: { count: 1, labels: ['github-token'] } }).engine);
    const blocked = await secret.s.run({ ticketKey: 'ABC-123' });
    assert.equal(blocked.kind, 'uncommitted');
    assert.match(blocked.kind === 'uncommitted' ? blocked.reason : '', /probable secret/);
    assert.equal(secret.ui.asked('git-commit').length, 0, 'no commit question is raised for a result with a secret');
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1');

    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-123 manual');
    const nothing = await session(dir, { run: async () => ({ kind: 'applied', summary: 's', files: [], uncommitted: [] }) }).s.run({ ticketKey: 'ABC-123' });
    assert.equal(nothing.kind, 'uncommitted');
    assert.match(nothing.kind === 'uncommitted' ? nothing.reason : '', /nothing changed/);
  } finally {
    done();
  }
});

test('when the writer applies nothing, nothing is committed and the engine\'s own result is passed on', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    const declined: DevAgentResult = { kind: 'declined', summary: 's' };
    const { s, ui } = session(dir, { run: async () => declined });
    assert.deepEqual(await s.run({ ticketKey: 'ABC-123' }), { kind: 'not_applied', result: declined });
    assert.deepEqual(ui.confirms.map((q) => q.action), ['plan-approve'], 'only the plan was asked: no validation, no commit question');
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1');
  } finally {
    done();
  }
});

test('files_changed comes from git across the whole branch, so a resumed run (a fresh session) still reads it (J8)', async () => {
  const { dir, done } = makeRepo();
  try {
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    writeFileSync(join(dir, 'a.ts'), 'a\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-123 first');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'b.ts'), 'b\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-123 second');
    writeFileSync(join(dir, 'c.ts'), 'uncommitted\n');
    // No run happened in this process: nothing remembers any iteration.
    const fresh = new PipelineGit(new NodeCommandRunner(), dir);
    assert.deepEqual(await fresh.filesChanged(), ['a.ts', 'c.ts', 'src/b.ts']);
    const r = await session(dir, writer(dir, HEALTH).engine).s.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'committed', JSON.stringify(r));
    assert.deepEqual(r.kind === 'committed' ? r.filesChanged : [], ['a.ts', 'c.ts', 'src/b.ts', 'src/health.ts']);
    assert.match(await fresh.branchDiff(), /\+export const ok = true;/);
  } finally {
    done();
  }
});

test('CRLF repositories and Windows path separators: the changed files still read as forward-slash paths', async () => {
  const { dir, done } = makeRepo({ autocrlf: true });
  try {
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    const w = writer(dir, [{ path: 'src/deep/health.ts', content: 'line one\r\nline two\r\n' }]);
    const r = await session(dir, w.engine).s.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'committed', JSON.stringify(r));
    assert.deepEqual(r.kind === 'committed' ? r.filesChanged : [], ['src/deep/health.ts']);
  } finally {
    done();
  }
});

test('the commit message follows jobs.git.commitMessage: key case, headline; 2.4.4: the title is never cut', () => {
  assert.equal(renderCommitMessage('{TICKET} {headline}', 'abc-123', '  Add   a health\ncheck '), 'ABC-123 Add a health check');
  assert.equal(renderCommitMessage('{ticket}: {headline}', 'ABC-123', 'Fix it'), 'abc-123: Fix it');
  assert.equal(renderCommitMessage('', 'ABC-123', 'Fix it'), 'ABC-123 Fix it');
  const title = '[SHOP] Back from the cart view leads to the home page instead of the item page';
  assert.equal(renderCommitMessage('{TICKET} {headline}', 'ABC-1', title), `ABC-1 ${title}`);
});

test('the pipeline git allow-list never bypasses hooks and never pushes, merges, resets, checks out or amends', () => {
  const allowed: string[][] = [['status', '--porcelain', '-uall'], ['add', '-A'], ['commit', '-m', 'ABC-123 x'], ['merge-base', 'main', 'HEAD'], ['rev-parse', '--short', 'HEAD']];
  for (const args of allowed) assert.equal(pipelineGitRefusal(args), undefined, args.join(' '));
  const refused: string[][] = [
    ['commit', '--no-verify', '-m', 'x'],
    ['commit', '-n', '-m', 'x'],
    ['commit', '-m', 'x', '--no-verify'],
    ['commit', '--amend', '-m', 'x'],
    ['commit', '-am', 'x'],
    ['commit', '-m', ''],
    ['push'],
    ['push', 'origin', 'HEAD'],
    ['merge', 'main'],
    ['reset', '--hard'],
    ['checkout', 'main'],
    ['switch', '--force', 'x'],
    ['switch', '-f', 'x'],
    ['switch', '--discard-changes', 'x'],
    ['switch', '-c', '-x'],
    ['pull'],
    ['pull', '--rebase'],
    ['pull', '--ff-only', '--force'],
    ['fetch', '--all'],
    ['fetch', '--force', 'origin', 'x'],
    ['ls-remote', 'origin'],
    ['stash'],
    ['rebase', 'main'],
    ['add', '.'],
    ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'x'],
    ['config', 'core.hooksPath', '/dev/null'],
  ];
  for (const args of refused) assert.match(pipelineGitRefusal(args) ?? '', /allow-list/, args.join(' '));
});

test('static: only this folder commits and publishes; the standalone agent stays no-commit; nothing here forces or bypasses hooks; 2.2.3: the one merge is the base, in gitOps.ts', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const here = __dirname;
  const parent = join(__dirname, '..');
  for (const f of readdirSync(here).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
    let code = strip(readFileSync(join(here, f), 'utf8'));
    // The ONE forced git command of this folder: cleanup.ts removes J.O.B.S's own left-over review copy (`jobs-review-*`), in exactly this argv,
    // allowed by exactly this guard. Taken out before the scan, so any other `--force` (here or anywhere in the folder) still fails.
    if (f === 'cleanup.ts') {
      const allowed = [/\[\s*'worktree',\s*'remove',\s*'--force',\s*plan\.path\s*\]/g, /c === '--force' && safePath\(d\) && basename\(d\)\.startsWith\(WORKTREE_PREFIX\)/g];
      for (const re of allowed) assert.equal((code.match(re) ?? []).length, 1, `cleanup.ts keeps exactly one ${re}`);
      for (const re of allowed) code = code.replace(re, '');
    }
    for (const re of [/no-verify/, /['"]reset['"]/, /['"]checkout['"]/, /['"]amend['"]/, /--amend/, /--force|--force-with-lease|['"]-f['"]|['"]--mirror['"]|['"]--delete['"]/, /createJiraIssue|editJiraIssue/])
      assert.ok(!re.test(code), `${f} matches ${re}`);
    if (f !== 'gitOps.ts') assert.ok(!/\[\s*['"]push['"]\s*,|git\s+push/.test(code), `${f} runs git push; only gitOps.ts may`);
    if (f !== 'publish.ts') assert.ok(!/gh\s+pr|['"]pr['"]\s*,\s*['"](create|list)['"]/.test(code), `${f} runs gh pr; only publish.ts may`);
    if (f !== 'gitOps.ts') assert.ok(!/['"]commit['"]/.test(code), `${f} runs git commit; only gitOps.ts may`);
    const merges = code.match(/\[\s*['"]merge['"][^\]]*\]/g) ?? [];
    if (f !== 'gitOps.ts') assert.deepEqual(merges, [], `${f} runs git merge; only gitOps.ts may`);
    else assert.deepEqual(merges, ["['merge', '--no-edit', base]", "['merge', '--abort']"], 'the base merge and its abort, nothing else');
  }
  for (const f of readdirSync(parent).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
    assert.ok(!/['"]commit['"]/.test(strip(readFileSync(join(parent, f), 'utf8'))), `devagent/${f} must stay no-commit`);
  }
  const panel = readFileSync(join(parent, 'panel.ts'), 'utf8');
  assert.match(panel, /Developer agent \(no commit\)/, 'the standalone command keeps its no-commit title and behaviour');
});

test('Adopting the criteria rewrites the ticket, and the remembered plan follows the new text (a resume keeps the approved plan)', async () => {
  const { dir, done } = makeRepo();
  try {
    let description = 'd';
    const written: RunMemo[] = [];
    const memory: RunMemory = { read: async () => undefined, write: async (_k, m) => void written.push(m), clear: async () => undefined };
    const extra = {
      memory,
      tickets: { getTicket: async (id: string) => ({ id, title: 'Add a health check', description, repo: 'acme/widget-app', labels: [] }) },
      proposeCriteria: async () => ['Given x, then y.'],
      adoptCriteria: async () => ((description = 'd\n\n## Acceptance criteria\n- Given x, then y.'), 'written'),
    };
    const { s } = session(dir, writer(dir, HEALTH).engine, { extra });
    assert.equal((await s.run({ ticketKey: 'ABC-123' })).kind, 'committed');
    const approved = written.find((m) => m.planApproved);
    assert.ok(approved, 'the approved plan is remembered');
    assert.equal(approved.ticket, ticketHash({ title: 'Add a health check', description }), 'under the ticket text as it is now');
  } finally {
    done();
  }
});

test('criteria proposed for a ticket that has none are kept with the plan until it is answered: a resume neither asks for them again nor shows others', async () => {
  const { dir, done } = makeRepo();
  try {
    let memo: RunMemo | undefined;
    const memory: RunMemory = { read: async () => memo, write: async (_k, m) => void (memo = m), clear: async () => void (memo = undefined) };
    let calls = 0;
    const extra = { memory, proposeCriteria: async () => [`Given proposal ${++calls}, then y.`], adoptCriteria: async () => 'written' };
    await session(dir, writer(dir, HEALTH).engine, { by: { 'plan-approve': false }, extra }).s.run({ ticketKey: 'ABC-123' });
    assert.equal(calls, 1);
    const again = session(dir, writer(dir, HEALTH).engine, { extra });
    assert.equal((await again.s.run({ ticketKey: 'ABC-123' })).kind, 'committed');
    assert.equal(calls, 1, 'not asked (and paid) twice');
    assert.match(again.ui.asked('plan-approve')[0]!.detail, /ACC-1: Given proposal 1, then y\./);
    assert.equal(memo?.proposed, undefined, 'answered: nothing is left waiting');
  } finally {
    done();
  }
});

test('Every stop short of the goal waits for the person; a finished run and the person\'s own "no" do not', () => {
  const nothing = { kind: 'nothing' as const, message: 'no edits' };
  assert.match(stopNeedsYou({ kind: 'not_applied', result: nothing }) ?? '', /Nothing was committed/);
  assert.match(stopNeedsYou({ kind: 'refused', reason: 'The worktree could not be made.' }) ?? '', /worktree could not be made/);
  assert.match(stopNeedsYou({ kind: 'uncommitted', reason: 'The plan was sent back 3 times, so J.O.B.S stopped.', files: [] }) ?? '', /sent back 3 times/);
  assert.match(stopNeedsYou({ kind: 'already_committed', branch: 'feature/ABC-1-x', filesChanged: ['a.ts'], result: nothing }) ?? '', /already committed/);
  assert.equal(stopNeedsYou({ kind: 'uncommitted', reason: 'You declined the plan. Nothing was written.', files: [] }), undefined);
  assert.equal(stopNeedsYou({ kind: 'uncommitted', reason: "You declined the commit. The edits stay in the run's worktree, uncommitted.", files: [] }), undefined);
});

test('A ticket with no criteria: they are proposed with the plan, the plan question shows them, and approving the plan adopts them (declining adopts nothing)', async () => {
  const { dir, done } = makeRepo();
  try {
    const adopted: string[][] = [];
    const extra = { proposeCriteria: async () => ['Given the app runs, when /health is called, then it answers ok.'], adoptCriteria: async (_k: string, c: string[]) => (adopted.push(c), 'written into the description') };
    const { s, ui } = session(dir, writer(dir, HEALTH).engine, { extra });
    const r = await s.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'committed');
    const plan = ui.asked('plan-approve')[0]!.detail;
    assert.match(plan, /## Acceptance criteria proposed by J\.O\.B\.S \(ABC-123 has none\)\nACC-1: Given the app runs, when \/health is called, then it answers ok\.\n\nApproving the plan also makes these the ticket's acceptance criteria/);
    assert.deepEqual(adopted, [['Given the app runs, when /health is called, then it answers ok.']], 'adopted once, in the ticket\'s own words (no ACC- prefix)');
  } finally {
    done();
  }
  const again = makeRepo();
  try {
    const adopted: string[][] = [];
    const extra = { proposeCriteria: async () => ['Given x, then y.'], adoptCriteria: async (_k: string, c: string[]) => (adopted.push(c), 'written') };
    await session(again.dir, writer(again.dir, HEALTH).engine, { by: { 'plan-approve': false }, extra }).s.run({ ticketKey: 'ABC-123' });
    assert.deepEqual(adopted, [], 'a declined plan adopts nothing');
  } finally {
    again.done();
  }
});
