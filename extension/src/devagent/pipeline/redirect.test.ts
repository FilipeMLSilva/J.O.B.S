//

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GitRunner } from '../../cockpit/letGoGit.js';
import { GateRegistry } from './gates.js';
import { adoptWork, detectTicketWork, retargetSetup, rewindRun, syncRun, unadoptedWork, workLine, type RedirectDeps } from './redirect.js';
import type { Checkout } from './repoDeduce.js';
import { MemoryRunMemory } from './runMemory.js';
import type { PipelineRunInput } from './session.js';
import { SetupState } from './setup.js';

const runner: GitRunner = {
  run: async (cmd, args, o) => {
    const r = spawnSync(cmd, args, { cwd: o.cwd, encoding: 'utf8' });
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  },
};

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const BRANCH = 'feature/ABC-1-dashboard';

/** Two checkouts with bare origins (acme/acme-admin, acme/acme-app), as the repo discovery would list them. */
function world(): { root: string; storage: string; mgmt: string; app: string; checkouts: Checkout[]; done: () => void } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-redirect-')));
  const storage = join(root, 'storage');
  mkdirSync(storage);
  const make = (name: string): string => {
    const dir = join(root, name);
    const bare = join(root, `${name}.git`);
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(root, 'clone', '-q', bare, dir);
    for (const [k, v] of [['user.email', 'user@example.test'], ['user.name', 'Dev'], ['commit.gpgsign', 'false']] as const) git(dir, 'config', k, v);
    writeFileSync(join(dir, 'README.md'), `${name}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'remote', 'set-head', 'origin', 'main');
    return dir;
  };
  const mgmt = make('acme-admin');
  const app = make('acme-app');
  const co = (path: string, name: string): Checkout => ({ path, name, key: name, ghName: name, where: 'child' });
  return { root, storage, mgmt, app, checkouts: [co(mgmt, 'acme/acme-admin'), co(app, 'acme/acme-app')], done: () => rmSync(root, { recursive: true, force: true }) };
}

/** A worktree of `repo` on the ticket branch, as a run (or a chat by hand) makes it. */
function worktree(repo: string, at: string, branch = BRANCH): string {
  git(repo, 'worktree', 'add', '-q', '-b', branch, at, 'origin/main');
  for (const [k, v] of [['user.email', 'user@example.test'], ['user.name', 'Dev'], ['commit.gpgsign', 'false']] as const) git(at, 'config', k, v);
  return at;
}

function deps(w: ReturnType<typeof world>, extra: Partial<RedirectDeps> = {}) {
  const started: PipelineRunInput[] = [];
  const notes: string[] = [];
  const gates = new GateRegistry();
  const memory = new MemoryRunMemory();
  const d: RedirectDeps = {
    storagePath: w.storage,
    git: runner,
    gates,
    memory,
    checkouts: async () => w.checkouts,
    running: () => false,
    start: async (input) => {
      started.push(input);
      return 'the run asks: approve the plan?';
    },
    follow: async () => 'the run asks again',
    note: (_k, line) => void notes.push(line),
    wait: async () => undefined,
    ...extra,
  };
  return { d, started, notes, gates, memory };
}

const ask = (gates: GateRegistry, runId: string, step: 'planning' | 'live' | 'validation') => gates.register({ runId, step, repos: [{ repo: 'this repo', files: ['the plan'] }], key: 'ABC-1', title: 'approve the plan?', message: 'plan' });

test('detectTicketWork: the worktree with the change, its uncommitted files, its local commit, not pushed; workLine says it in one line', async () => {
  const w = world();
  try {
    const wt = worktree(w.app, join(w.root, 'app-wt'));
    writeFileSync(join(wt, 'fix.ts'), 'fixed\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'ABC-1 fix');
    writeFileSync(join(wt, 'notes.md'), 'docs\n');
    const found = await detectTicketWork(runner, 'ABC-1', w.checkouts);
    assert.equal(found.length, 1);
    const f = found[0]!;
    assert.deepEqual([f.repo, f.branch, f.inWorktree, f.ahead, f.onOrigin, f.uncommitted, f.files], ['acme/acme-app', BRANCH, true, 1, false, ['notes.md'], ['fix.ts', 'notes.md']]);
    assert.equal(workLine(f), `2 files changed, 1 local commit in acme/acme-app (worktree ${wt.split('\\').join('/')}, branch ${BRANCH}, 1 file uncommitted, not pushed)`);
  } finally {
    w.done();
  }
});

test('retargetSetup: the run moved to another repository: the old empty worktree and branch are removed and forgotten; one with work is kept and said', async () => {
  for (const withWork of [false, true]) {
    const w = world();
    try {
      const old = worktree(w.mgmt, join(w.root, 'mgmt-wt'));
      if (withWork) writeFileSync(join(old, 'wip.ts'), 'half\n');
      const state = new SetupState(w.storage, 'ABC-1');
      await state.record('this repo', BRANCH, old);
      const traces: string[] = [];
      const said = await retargetSetup({ key: 'ABC-1', storagePath: w.storage, chosen: [{ path: w.app, name: 'acme/acme-app' }], slotOf: () => 'this repo', git: runner, trace: (l) => traces.push(l) });
      assert.deepEqual((await state.readAll()).worktrees, {}, 'the old slot is forgotten: the run makes its worktree in acme-app');
      assert.match(said[0]!, /^ABC-1 no longer works in acme-admin \(now acme\/acme-app\)/);
      if (withWork) {
        assert.ok(existsSync(join(old, 'wip.ts')), 'work is never discarded');
        assert.match(said[0]!, /kept, with work of its own: .*uncommitted changes/);
        assert.deepEqual((await state.readAll()).left, [old], 'left behind: not offered for adoption at every run start');
        assert.deepEqual(await unadoptedWork(runner, w.storage, 'ABC-1', w.checkouts), []);
      } else {
        assert.ok(!existsSync(old), 'the empty worktree is removed');
        assert.equal(git(w.mgmt, 'branch', '--list', BRANCH), '', 'and its empty branch');
      }
      assert.ok(traces.some((l) => l.startsWith('[jobs-devagent] setup: ABC-1 no longer works in acme-admin')));
    } finally {
      w.done();
    }
  }
});

test('retargetSetup: a chosen checkout\'s worktree recorded under its name (adopted work) moves to the slot the session uses', async () => {
  const w = world();
  try {
    const wt = worktree(w.app, join(w.root, 'app-wt'));
    const state = new SetupState(w.storage, 'ABC-1');
    await state.record('acme/acme-app', BRANCH, wt);
    await state.pin(['acme/acme-app']);
    await retargetSetup({ key: 'ABC-1', storagePath: w.storage, chosen: [{ path: w.app, name: 'acme/acme-app' }], slotOf: () => 'this repo', git: runner, trace: () => undefined });
    const now = await state.readAll();
    assert.deepEqual(now, { branches: { 'this repo': BRANCH }, worktrees: { 'this repo': wt }, repos: ['acme/acme-app'] });
  } finally {
    w.done();
  }
});

test('syncRun: work committed by hand in acme-app while the run waits on the old plan question: found, the stale question closed as replaced, the run re-pinned and resumed with Planning first', async () => {
  const w = world();
  try {
    const old = worktree(w.mgmt, join(w.root, 'mgmt-wt'));
    const t = deps(w);
    await new SetupState(w.storage, 'ABC-1').record('this repo', BRANCH, old);
    await t.memory.write('ABC-1', { ticket: 'h', plan: 'Change acme-admin', planApproved: false });
    const opened = ask(t.gates, 'run-1', 'planning');
    const live = ask(t.gates, 'run-1', 'live');
    const wt = worktree(w.app, join(w.root, 'app-wt'), 'feature/ABC-1-app');
    writeFileSync(join(wt, 'useUserHeartBeat.ts'), 'save always\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'ABC-1 save the user');

    const out = await syncRun({ key: 'abc-1' }, t.d);
    assert.match(out, /^Adopted: 1 file changed, 1 local commit in acme\/acme-app/);
    assert.match(out, /Closed 1 pending question \(planning\): replaced/);
    assert.match(out, /Planning first, with the change as the planner's context/);
    assert.match(out, /The 1 local commit is kept and pushed by Commit & Push/);
    assert.match(out, /the run asks: approve the plan\?$/);
    assert.deepEqual(await opened.answer, { action: 'decline' });
    assert.equal(t.gates.replacedReason('run-1'), 'adopted the work in acme/acme-app', 'the run that asked learns why');
    assert.equal(t.gates.pendingFor('ABC-1').map((g) => g.gateId).join(), live.gate.gateId, "the chat's live-action question is not the pipeline's: kept");
    const s = t.started[0]!;
    assert.deepEqual([s.ticketKey, s.from, s.rewind, s.previous], ['ABC-1', 'tests', 'planning', 'Change acme-admin']);
    assert.match(s.adopted!, /1 file changed, 1 local commit in acme\/acme-app/);
    assert.match(s.instructions!, /already made outside the pipeline.*useUserHeartBeat\.ts.*Do not plan to write it again/);
    const state = await new SetupState(w.storage, 'ABC-1').readAll();
    assert.deepEqual(state.repos, ['acme/acme-app'], 'pinned to acme-app');
    assert.equal(state.worktrees['acme/acme-app']!.split('\\').join('/'), wt.split('\\').join('/'), 'its worktree and branch are the run\'s');
    assert.equal(state.branches['acme/acme-app'], 'feature/ABC-1-app');
    assert.ok(t.notes.some((l) => /^\[jobs-devagent\] adopted: 1 file changed/.test(l)));
    assert.equal(readFileSync(join(wt, 'useUserHeartBeat.ts'), 'utf8'), 'save always\n', 'nothing is discarded');
  } finally {
    w.done();
  }
});

test('syncRun: an approved plan for the same repository stands (Self-Review next, no new plan); nothing found leaves the run as it was', async () => {
  const w = world();
  try {
    const t = deps(w);
    assert.match(await syncRun({ key: 'ABC-1' }, t.d), /^No work of ABC-1 found outside the pipeline: no branch named after ABC-1/);
    assert.equal(t.started.length, 0);
    const wt = worktree(w.app, join(w.root, 'app-wt'));
    await new SetupState(w.storage, 'ABC-1').record('this repo', BRANCH, wt);
    await t.memory.write('ABC-1', { ticket: 'h', plan: 'Fix acme-app', planApproved: true });
    writeFileSync(join(wt, 'a.ts'), 'x\n');
    const out = await syncRun({ key: 'ABC-1', repo: 'acme-app' }, t.d);
    assert.match(out, /The approved plan stands: the run resumes at Tests/);
    assert.deepEqual([t.started[0]!.from, t.started[0]!.rewind, t.started[0]!.instructions], ['tests', 'tests', undefined]);
  } finally {
    w.done();
  }
});

test('syncRun adopts the work of EVERY repository, and naming one never drops a run repository that still holds a change', async () => {
  const w = world();
  try {
    const t = deps(w);
    const state = new SetupState(w.storage, 'ABC-1');
    const admin = worktree(w.mgmt, join(w.root, 'admin-wt'));
    await state.record('acme/acme-admin', BRANCH, admin);
    await state.pin(['acme/acme-admin']);
    writeFileSync(join(admin, 'admin.ts'), 'the run\'s change\n');
    const app = worktree(w.app, join(w.root, 'app-wt'));
    writeFileSync(join(app, 'app.ts'), 'by hand\n');
    const out = await syncRun({ key: 'ABC-1', repo: 'acme-app' }, t.d);
    assert.match(out, /^Adopted: 1 file changed in acme\/acme-app[^;]*; 1 file changed in acme\/acme-admin/, out);
    assert.doesNotMatch(out, /not adopted/);
    const after = await state.readAll();
    assert.deepEqual([...(after.repos ?? [])].sort(), ['acme/acme-admin', 'acme/acme-app'], 'both repositories stay pinned');
    assert.deepEqual(Object.keys(after.worktrees).sort(), ['acme/acme-admin', 'acme/acme-app']);
    assert.match(t.started[0]!.adopted!, /acme\/acme-app.*; .*acme\/acme-admin/);
    assert.match(t.started[0]!.instructions!, /in 2 repositories.*acme\/acme-app: app\.ts; acme\/acme-admin: admin\.ts/);
  } finally {
    w.done();
  }
});

test('unadoptedWork (the check at run start): only a worktree the run did not record, with a change; adoptWork pins it and says how the run resumes', async () => {
  const w = world();
  try {
    const own = worktree(w.mgmt, join(w.root, 'mgmt-wt'));
    writeFileSync(join(own, 'resume.ts'), 'the run\'s own change\n');
    await new SetupState(w.storage, 'ABC-1').record('this repo', BRANCH, own);
    assert.deepEqual(await unadoptedWork(runner, w.storage, 'ABC-1', w.checkouts), [], "the run's own worktree is its resume material, not outside work");
    const wt = worktree(w.app, join(w.root, 'app-wt'), 'feature/ABC-1-app');
    writeFileSync(join(wt, 'fix.ts'), 'x\n');
    const found = await unadoptedWork(runner, w.storage, 'ABC-1', w.checkouts);
    assert.deepEqual(found.map((f) => f.path), [wt.split('\\').join('/')]);
    const a = await adoptWork('ABC-1', found[0]!, { storagePath: w.storage, git: runner, memory: new MemoryRunMemory() });
    assert.equal(a.input.from, 'tests');
    assert.ok(a.said.some((l) => /works in acme\/acme-app from now on/.test(l)), a.said.join(' | '));
  } finally {
    w.done();
  }
});

test('rewindRun: "re-plan" with the plan question open and the same repository is that question\'s revise, followed in the chat', async () => {
  const w = world();
  try {
    const t = deps(w);
    const opened = ask(t.gates, 'run-1', 'planning');
    const out = await rewindRun({ key: 'ABC-1', to: 'planning', instructions: 'keep the cache warm' }, t.d);
    assert.deepEqual(await opened.answer, { action: 'revise', instructions: 'keep the cache warm' });
    assert.match(out, /^Sent the plan back to the planner with the person's words.*\n\nthe run asks again$/s);
    assert.equal(t.started.length, 0, 'the same run goes on: no restart');
  } finally {
    w.done();
  }
});

test('rewindRun: "Re-Plan taking into account acme-app": the old question is replaced, the run re-pinned to acme-app, the planner gets the words and the old plan; code is kept unless asked', async () => {
  const w = world();
  try {
    const t = deps(w);
    const old = worktree(w.mgmt, join(w.root, 'mgmt-wt'));
    writeFileSync(join(old, 'half.ts'), 'half\n');
    await new SetupState(w.storage, 'ABC-1').record('this repo', BRANCH, old);
    await t.memory.write('ABC-1', { ticket: 'h', research: 'r', plan: 'Change acme-admin', planApproved: false });
    const opened = ask(t.gates, 'run-1', 'planning');
    const out = await rewindRun({ key: 'ABC-1', to: 'planning', instructions: 'Re-Plan taking into account acme-app, not acme-admin' }, t.d);
    assert.deepEqual(await opened.answer, { action: 'decline' });
    assert.match(t.gates.replacedReason('run-1')!, /^going back to Planning in acme\/acme-app with your instructions$/);
    assert.match(out, /^ABC-1: back to Planning\. Closed 1 pending question \(planning\): replaced/);
    assert.match(out, /The run works in acme\/acme-app from now on/);
    assert.deepEqual((await new SetupState(w.storage, 'ABC-1').readAll()).repos, ['acme/acme-app'], 'only the repository the words name, not the one they turn away from');
    assert.ok(existsSync(join(old, 'half.ts')), "another repository's work is never discarded here");
    const s = t.started[0]!;
    assert.deepEqual([s.rewind, s.from, s.instructions, s.previous], ['planning', undefined, 'Re-Plan taking into account acme-app, not acme-admin', 'Change acme-admin']);
    const memo = (await t.memory.read('ABC-1'))!;
    assert.deepEqual([memo.plan, memo.planApproved, memo.research], [undefined, false, 'r'], 'the plan is forgotten, the research kept');
    // Words for a later step are the writer's task; the run resumes there with the code kept
    assert.match(await rewindRun({ key: 'ABC-1', to: 'tests', instructions: 'run the Cypress spec too' }, t.d), /^ABC-1: back to Tests\./);
    const later = t.started[t.started.length - 1]!;
    assert.deepEqual([later.rewind, later.from, later.task, later.instructions], ['tests', 'tests', 'run the Cypress spec too', undefined]);
    assert.match(await rewindRun({ key: 'ABC-1', to: 'planning', repos: ['acme/nowhere'] }, t.d), /^Not sent back: acme\/nowhere is not checked out here/);
  } finally {
    w.done();
  }
});

test('rewindRun: back to Planning in the same repository keeps the run\'s code and says so; discard: true resets it', async () => {
  const w = world();
  try {
    const t = deps(w);
    const wt = worktree(w.app, join(w.root, 'app-wt'));
    writeFileSync(join(wt, 'mine.ts'), 'mine\n');
    await new SetupState(w.storage, 'ABC-1').record('this repo', BRANCH, wt);
    const kept = await rewindRun({ key: 'ABC-1', to: 'planning', instructions: 'smaller' }, t.d);
    assert.match(kept, /Kept: 1 file changed in acme\/acme-app .*ask to discard it to start clean/);
    assert.doesNotMatch(kept, /Discarded/, '2.5.2 (ACME-1891): nothing was discarded, so nothing says it was');
    assert.ok(existsSync(join(wt, 'mine.ts')));
    const gone = await rewindRun({ key: 'ABC-1', to: 'development', instructions: 'use the hook', discard: true }, t.d);
    assert.match(gone, /is back to where it left the default branch/);
    assert.match(gone, /Discarded in acme\/acme-app: /);
    assert.doesNotMatch(gone, /Discarded from the run's worktrees/);
    const clean = await rewindRun({ key: 'ABC-1', to: 'planning' }, t.d);
    assert.match(clean, /No code was discarded/);
    assert.doesNotMatch(clean, /Discarded|Kept: \d/);
    assert.ok(!existsSync(join(wt, 'mine.ts')));
    assert.equal(t.started[1]!.task, 'use the hook', 'Development gets the words as its task');
  } finally {
    w.done();
  }
});

test('a run repository whose git cannot answer stays pinned; one whose folder is gone does not', async () => {
  for (const gone of [false, true]) {
    const w = world();
    try {
      const t = deps(w);
      const state = new SetupState(w.storage, 'ABC-1');
      const admin = join(w.root, 'admin-broken');
      if (!gone) mkdirSync(admin);
      await state.record('acme/acme-admin', BRANCH, admin);
      await state.pin(['acme/acme-admin']);
      const app = worktree(w.app, join(w.root, 'app-wt'));
      writeFileSync(join(app, 'app.ts'), 'by hand\n');
      await syncRun({ key: 'ABC-1', repo: 'acme-app' }, t.d);
      assert.equal(((await state.readAll()).repos ?? []).includes('acme/acme-admin'), !gone, gone ? 'gone' : 'unreadable');
    } finally {
      w.done();
    }
  }
});
