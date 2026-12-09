// integration, M2: three hardening rules from the earlier tool's gaps, against REAL git in temp repositories.
//   (a) secret files and probable secrets never reach `git add -A`;
//   (b) a git command line cannot hide its subcommand behind -c, -C, or a compound command;
//   (c) the branch guard refuses develop, master, main, release/* and `jobs.git.protectedBranches`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { refusalFor } from '../../live/allowList.js';
import { gitCommandLineRefusal, gitInvocations, splitCompound } from '../../live/gitCommandLine.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import type { DevAgentInput, DevAgentResult } from '../engine.js';
import { FakeUi } from '../fakePorts.js';
import { checkTicketBranch, protectedBy } from './branchGuard.js';
import { PipelineGit, blockedSecretFiles, pipelineGitRefusal } from './gitOps.js';
import { PipelineSession, pipelineResultText } from './session.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepo(): { dir: string; done: () => void } {
  const { dir } = cloneWorld('jobs-m2-widget-app-', 'm2', (dir) => {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'dev@example.invalid');
    git(dir, 'config', 'user.name', 'Dev');
    git(dir, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'README.md'), 'widget-app\n');
    writeFileSync(join(dir, '.env.example'), 'PORT=1\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
    git(dir, 'switch', '-q', '-c', 'feature/ABC-123-add-a-health-check');
    return { dir };
  });
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function rig(dir: string, files: { path: string; content: string }[], scan: (diff: string) => { found: boolean; count: number; labels: string[] } = () => ({ found: false, count: 0, labels: [] })) {
  const ui = new FakeUi(true);
  const scanned: string[] = [];
  const engine = {
    async run(_input: DevAgentInput): Promise<DevAgentResult> {
      for (const f of files) {
        mkdirSync(join(dir, ...f.path.split('/').slice(0, -1)), { recursive: true });
        writeFileSync(join(dir, ...f.path.split('/')), f.content);
      }
      return { kind: 'applied', summary: 's', files: files.map((f) => ({ path: f.path, added: 1, removed: 0 })), uncommitted: files.map((f) => f.path) };
    },
  };
  const session = new PipelineSession({
    engine,
    git: new PipelineGit(new NodeCommandRunner(), dir),
    tickets: { getTicket: async (id) => ({ id, title: 'Add a health check', description: 'd', repo: 'acme/widget-app', labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        if (method === 'adhoc/branchName') return { branch: 'feature/ABC-123-add-a-health-check' } as T;
        if (method === 'devagent/secretBlocked') return { incidentReport: '<storage>/incident-reports/devagent-secret.md' } as T;
        if (method === 'review/scanSecrets') {
          scanned.push((params as { diff: string }).diff);
          return scan((params as { diff: string }).diff) as T;
        }
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: '<storage>',
    ui,
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: () => undefined,
  });
  return { session, ui, scanned };
}

test('M2a: a new .env, .pem, .key or id_* file is never staged, and the answer names it', async () => {
  for (const name of ['.env', '.env.local', 'certs/server.pem', 'keys/signing.key', 'id_ed25519']) {
    const repo = makeRepo();
    try {
      const { session, ui } = rig(repo.dir, [{ path: 'src/health.ts', content: 'export const ok = true;\n' }, { path: name, content: 'harmless placeholder\n' }]);
      const r = await session.run({ ticketKey: 'ABC-123' });
      assert.equal(r.kind, 'uncommitted', name);
      assert.ok(r.kind === 'uncommitted' && r.incidentReport, `${name}: a breakage report is written`);
      assert.match(r.kind === 'uncommitted' ? r.reason : '', new RegExp(name.replace(/[.]/g, '\\.')), name);
      assert.equal(ui.asked('git-commit').length, 0, `${name}: the user is not asked to commit what would be refused`);
      assert.equal(git(repo.dir, 'log', '--oneline').split('\n').length, 1, `${name}: nothing was committed`);
      assert.equal(git(repo.dir, 'diff', '--cached', '--name-only'), '', `${name}: nothing was staged`);
    } finally {
      repo.done();
    }
  }
});

test('M2a: PipelineGit.commit itself refuses a new secret-named file, even when the session is bypassed', async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo.dir, '.env'), 'x\n');
    writeFileSync(join(repo.dir, 'a.ts'), 'export {};\n');
    const done = await new PipelineGit(new NodeCommandRunner(), repo.dir).commit('ABC-123 x');
    assert.equal(done.ok, false);
    assert.equal(git(repo.dir, 'diff', '--cached', '--name-only'), '', 'git add -A never ran');
  } finally {
    repo.done();
  }
});

test('M2a: a secret-named file that git already tracks is fine, and an edit to it commits', async () => {
  const repo = makeRepo();
  try {
    const { session } = rig(repo.dir, [{ path: '.env.example', content: 'PORT=2\n' }]);
    const r = await session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'committed');
    assert.deepEqual(blockedSecretFiles([{ code: ' M', path: '.env' }, { code: 'M ', path: 'a/id_rsa' }, { code: '??', path: 'notes.txt' }]), []);
    assert.deepEqual(blockedSecretFiles([{ code: '??', path: 'a/.env.production' }, { code: 'A ', path: 'b/x.PEM' }]), ['a/.env.production', 'b/x.PEM']);
  } finally {
    repo.done();
  }
});

test('M2a: the secret scan runs over what git add -A would stage, including a NEW file, before anything is staged', async () => {
  const repo = makeRepo();
  try {
    const marker = 'TOKEN-SHAPED-0123456789';
    const { session, scanned } = rig(
      repo.dir,
      [{ path: 'src/new.ts', content: `export const t = '${marker}';\n` }],
      (diff) => (diff.includes(marker) ? { found: true, count: 1, labels: ['test token'] } : { found: false, count: 0, labels: [] }),
    );
    // A tracked edit that predates the writer must be scanned too.
    writeFileSync(join(repo.dir, 'README.md'), 'widget-app, edited\n');
    const r = await session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'uncommitted');
    assert.match(r.kind === 'uncommitted' ? r.reason : '', /what would be staged/);
    assert.equal(r.kind === 'uncommitted' ? r.incidentReport : '', '<storage>/incident-reports/devagent-secret.md', 'a breakage report is written when the secret check blocks the commit');
    const pending = scanned.find((d) => d.includes('src/new.ts'));
    assert.ok(pending && pending.includes('widget-app, edited') && pending.includes(`+export const t = '${marker}'`), 'both the tracked edit and the new file are in the scanned diff');
    assert.equal(git(repo.dir, 'diff', '--cached', '--name-only'), '', 'nothing was staged');
  } finally {
    repo.done();
  }
});

test('M2b: git -c k=v <cmd> and git -C <dir> <cmd> are refused by both argv filters', () => {
  const lines = [
    ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'x'],
    ['-c', 'core.hooksPath=/dev/null', 'status', '--porcelain', '-uall'],
    ['-ccore.hooksPath=/x', 'add', '-A'],
    ['-C', '..', 'status', '--porcelain', '-uall'],
    ['-C../other', 'status', '--porcelain', '-uall'],
    ['--git-dir=/elsewhere/.git', 'status', '--porcelain', '-uall'],
    ['--work-tree', '/elsewhere', 'add', '-A'],
    ['--no-pager', '-c', 'alias.x=!sh', 'diff', 'HEAD'],
  ];
  for (const args of lines) {
    assert.match(pipelineGitRefusal(args) ?? '', /global options/, `pipeline: git ${args.join(' ')}`);
    assert.match(refusalFor('git', args) ?? '', /global options/, `live: git ${args.join(' ')}`);
  }
  // The same shapes without the global option stay allowed where they were.
  assert.equal(pipelineGitRefusal(['status', '--porcelain', '-uall']), undefined);
  assert.equal(refusalFor('git', ['fetch', 'origin']), undefined);
});

test('M2b: git -c, git -C and compound lines (&&, ;, |, ||, $( ), backticks) are caught in a command LINE', () => {
  const pipelineOk = (args: string[]) => pipelineGitRefusal(args);
  // Allowed: plain allowed commands, alone and chained with each other.
  assert.equal(gitCommandLineRefusal('git status --porcelain -uall', pipelineOk), undefined);
  assert.equal(gitCommandLineRefusal('git status --porcelain -uall && git add -A', pipelineOk), undefined);
  const refused = [
    'git -c core.hooksPath=/dev/null commit -m x',
    'git -C /elsewhere status --porcelain -uall',
    'git status --porcelain -uall && git -c core.hooksPath=/dev/null commit -m x',
    'git status --porcelain -uall; git -C .. add -A',
    'git status --porcelain -uall | git -c core.pager=x diff HEAD',
    'git status --porcelain -uall || git -C . add -A',
    'git status --porcelain -uall && git push origin HEAD',
    'git status --porcelain -uall; rm -rf .',
    'git status --porcelain -uall | sh',
    'git status --porcelain -uall & git push',
    'git status --porcelain -uall\ngit -c a=b add -A',
    'echo $(git -c core.hooksPath=x commit -m y)',
    'echo `git -C .. add -A`',
    'env GIT_DIR=/x git -c a=b status --porcelain -uall',
    'sudo git -C .. status --porcelain -uall',
    '/usr/bin/git -c a=b status --porcelain -uall',
    'git.exe -C .. status --porcelain -uall',
    '"git" -c a=b status --porcelain -uall',
    '(git status --porcelain -uall && git -c a=b add -A)',
  ];
  for (const line of refused) assert.ok(gitCommandLineRefusal(line, pipelineOk), `must be refused: ${line}`);
  // A separator inside a quoted commit message is not a second command.
  assert.equal(gitCommandLineRefusal('git commit -m "ABC-123 fix a && b; c | d"', pipelineOk), undefined);
  assert.deepEqual(splitCompound('a && b; c | d || e & f'), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(gitInvocations('git -C .. -c a=b status')[0]?.git?.globals.length, 2);
});

test('M2c: the branch guard refuses develop, master, main and release/* with no setting at all', async () => {
  for (const name of ['develop', 'master', 'main', 'release/1.2', 'release/2024-q3/hotfix']) {
    const port = fakeGit(name, 'trunk-that-is-not-this');
    const r = await checkTicketBranch(port);
    assert.equal(r.ok, false, name);
    assert.match(r.ok ? '' : r.reason, /protected branch/, name);
  }
  assert.equal((await checkTicketBranch(fakeGit('feature/ABC-123-x', 'main'))).ok, true);
  assert.equal((await checkTicketBranch(fakeGit('releases-notes', 'main'))).ok, true, 'release/* is not release-*');
});

test('M2c: jobs.git.protectedBranches adds names and patterns on top of the built-in list', async () => {
  const extra = ['staging', 'hotfix/*', 'prod.v1'];
  for (const name of ['staging', 'hotfix/ABC-9', 'prod.v1']) {
    const r = await checkTicketBranch(fakeGit(name, 'trunk'), undefined, extra);
    assert.equal(r.ok, false, name);
  }
  assert.equal((await checkTicketBranch(fakeGit('prodxv1', 'trunk'), undefined, extra)).ok, true, 'the dot in a name is literal');
  assert.equal((await checkTicketBranch(fakeGit('staging-2', 'trunk'), undefined, extra)).ok, true);
  assert.equal(protectedBy('hotfix/x', ['', '  ', 'hotfix/*']), 'hotfix/*');
  assert.equal(protectedBy('main'), 'main');
});

test('M2c: a checkout on a branch jobs.git.protectedBranches names is never written on: Setup moves the work to the ticket branch', async () => {
  const repo = makeRepo();
  try {
    git(repo.dir, 'switch', '-q', '-c', 'staging');
    const wrote: string[] = [];
    const storage = mkdtempSync(join(tmpdir(), 'jobs-f4-storage-'));
    const s = new PipelineSession({
      engine: { run: async () => (wrote.push(git(repo.dir, 'branch', '--show-current')), { kind: 'declined' } as unknown as DevAgentResult) },
      git: new PipelineGit(new NodeCommandRunner(), repo.dir),
      tickets: { getTicket: async (id) => ({ id, title: 't', description: 'd', repo: 'acme/widget-app', labels: [] }) },
      sidecar: { request: async <T>() => ({ branch: 'feature/ABC-123-t' }) as T },
      storagePath: storage,
      ui: new FakeUi(true),
      settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}', protectedBranches: ['staging'] }),
      trace: () => undefined,
    });
    await s.run({ ticketKey: 'ABC-123' });
    // the repo already has a branch of ABC-123 (made by makeRepo), so the run continues it (a ticket started outside J.O.B.S);
    // either way the writer never runs on the protected branch.
    assert.deepEqual(wrote, ['feature/ABC-123-add-a-health-check'], 'the writer ran on the ticket\'s existing branch, not on staging');
  } finally {
    repo.done();
  }
});

test('M2c: the final guard still refuses a protected branch when Setup cannot say the default (no default branch, protected current)', async () => {
  const r = await checkTicketBranch(fakeGit('staging', 'main'), undefined, ['staging']);
  assert.equal(r.ok, false);
});

function fakeGit(branch: string, base: string) {
  return {
    currentBranch: async () => ({ kind: 'branch' as const, name: branch }),
    defaultBranch: async () => base,
    statusPaths: async () => [],
    filesChanged: async () => [],
    branchDiff: async () => '',
    blockedFiles: async () => [],
    pendingDiff: async () => '',
    commit: async () => ({ ok: false as const, message: 'unused' }),
    diffStat: async () => '',
    remoteUrl: async () => undefined,
    push: async () => ({ ok: false as const, message: 'unused' }),
    localBranchExists: async () => false,
    remoteBranchExists: async () => false,
    fetchBranch: async () => ({ ok: false as const, message: 'unused' }),
    switchTo: async () => ({ ok: false as const, message: 'unused' }),
    createBranch: async () => ({ ok: false as const, message: 'unused' }),
    pullFastForward: async () => ({ ok: false as const, message: 'unused' }),
  };
}

// The branch's own commits are the change: the resume goes on from Tests with them (it used to end "already committed", Stopped)
test('J8 on resume: a run that finds the work already committed goes on with it from git and commits nothing again', async () => {
  const repo = makeRepo();
  try {
    const first = rig(repo.dir, [{ path: 'src/health.ts', content: 'export const ok = true;\n' }, { path: 'src/more.ts', content: 'export const more = 1;\n' }]);
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'committed');
    // A fresh session (the run was killed after the commit): the writer proposes what is already in the files.
    const again = new PipelineSession({
      engine: { run: async () => ({ kind: 'nothing', message: 'The proposed edits match what is already in the files.' }) as DevAgentResult },
      git: new PipelineGit(new NodeCommandRunner(), repo.dir),
      tickets: { getTicket: async (id) => ({ id, title: 'Add a health check', description: 'd', repo: 'acme/widget-app', labels: [] }) },
      sidecar: { request: async <T>() => ({ branch: 'feature/ABC-123-add-a-health-check' }) as T },
      storagePath: '<storage>',
      ui: new FakeUi(true),
      settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
      trace: () => undefined,
    });
    const r = await again.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'committed', pipelineResultText(r));
    assert.deepEqual(r.kind === 'committed' ? r.filesChanged : [], ['src/health.ts', 'src/more.ts']);
    assert.match(r.kind === 'committed' ? r.message : '', /nothing new to commit: the local commit\(s\) already on feature\/ABC-123-add-a-health-check/);
    assert.equal(git(repo.dir, 'log', '--oneline').split('\n').length, 2, 'seed plus the one commit; no second commit');
  } finally {
    repo.done();
  }
});
