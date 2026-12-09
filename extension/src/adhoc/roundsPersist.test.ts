// B7b M6 (Opus ruling B7a #6): the Self-Review round counts of a chat job's push are stored per worktree and branch in run storage, so a window
// restart cannot reset the loop's cap (a restart used to forget the rounds, and the backstop `jobs.review.rounds` could be walked around).

import '../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import type { SelfReviewPort } from '../devagent/pipeline/selfReview.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { newChatPushState, pushChatJob } from './chatPush.js';
import { createChatPushPorts, type ChatPushHostDeps } from './chatPushHost.js';

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const fwd = (p: string): string => p.replace(/\\/g, '/');

function world(): { root: string; wt: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'jobs-b7b-rounds-'));
  const origin = join(root, 'origin.git');
  const main = join(root, 'app');
  const wt = join(root, 'app-wt');
  mkdirSync(main);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(main, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) git(main, 'config', k, v);
  mkdirSync(join(main, 'src'));
  writeFileSync(join(main, 'src', 'a.ts'), 'export const a = 1;\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'remote', 'add', 'origin', fwd(origin));
  git(main, 'push', '-q', 'origin', 'main');
  git(main, 'remote', 'set-head', 'origin', 'main');
  git(main, 'worktree', 'add', '-q', '-b', 'feature/x', wt);
  git(wt, 'push', '-q', 'origin', 'feature/x');
  return { root, wt, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** One "window": fresh ports over the same rounds file. A review that always finds a DIFFERENT blocking problem (so only the cap can stop the loop). */
function windowOf(roundsFile: string, cap: number, counter: { n: number }) {
  const review: SelfReviewPort = {
    async review() {
      counter.n += 1;
      return { ok: true, verdict: 'fix', findings: [{ severity: 'blocking', file: `src/f${counter.n}.ts`, line: counter.n * 10, problem: `problem number ${counter.n} is different`, fix: 'fix it' }], criteria: [] };
    },
  };
  const d: ChatPushHostDeps = { runner: new NodeCommandRunner(), registry: () => new GateRegistry(), scan: async () => false, selfReview: () => review, protectedBranches: () => [], autoPush: () => false, rounds: () => cap, trace: () => undefined, roundsFile };
  return createChatPushPorts(d);
}

const commit = (wt: string, file: string, text: string): void => {
  mkdirSync(join(wt, file, '..'), { recursive: true });
  writeFileSync(join(wt, file), text);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', `edit ${file}`);
};

test('a window restart does not reset the Self-Review round count: round 2 after a restart hits the cap of 2', { timeout: 120_000 }, async () => {
  const w = world();
  try {
    const roundsFile = join(w.root, 'storage', 'self-review-rounds.json');
    const counter = { n: 0 };
    commit(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const first = await pushChatJob(windowOf(roundsFile, 2, counter), { worktree: w.wt });
    assert.equal(first.status, 'refused', JSON.stringify(first));
    assert.match(first.status === 'refused' ? first.message : '', /round 1/);
    assert.ok(existsSync(roundsFile), 'the rounds are in run storage');
    // the window restarts: new ports, empty memory, the same run storage
    commit(w.wt, 'src/a.ts', 'export const a = 3;\n');
    const second = await pushChatJob(windowOf(roundsFile, 2, counter), { worktree: w.wt });
    assert.equal(second.status, 'needs-you', `the cap held across the restart: ${JSON.stringify(second)}`);
    assert.match(second.status === 'needs-you' ? second.message : '', /backstop of 2/);
  } finally {
    w.done();
  }
});

test('the rounds are per worktree AND branch: another branch of the same worktree starts at round 1', { timeout: 120_000 }, async () => {
  const w = world();
  try {
    const roundsFile = join(w.root, 'storage', 'self-review-rounds.json');
    const counter = { n: 0 };
    commit(w.wt, 'src/a.ts', 'export const a = 2;\n');
    await pushChatJob(windowOf(roundsFile, 5, counter), { worktree: w.wt });
    const stored = JSON.parse(readFileSync(roundsFile, 'utf8')) as { loops: Record<string, { rounds: number }> };
    const keys = Object.keys(stored.loops);
    assert.equal(keys.length, 1);
    assert.match(keys[0]!, /feature\/x$/);
    assert.equal(stored.loops[keys[0]!]!.rounds, 1);
    // another branch in the same worktree: its own count
    git(w.wt, 'switch', '-q', '-c', 'feature/y');
    commit(w.wt, 'src/b.ts', 'export const b = 1;\n');
    const other = await pushChatJob(windowOf(roundsFile, 5, counter), { worktree: w.wt });
    assert.match(other.status === 'refused' ? other.message : JSON.stringify(other), /round 1/);
    assert.equal(Object.keys((JSON.parse(readFileSync(roundsFile, 'utf8')) as { loops: Record<string, unknown> }).loops).length, 2);
  } finally {
    w.done();
  }
});

test('the state without a rounds file behaves as before (in memory only), and a damaged or empty rounds file is ignored, never an error', { timeout: 60_000 }, () => {
  const mem = newChatPushState();
  mem.loops.set('k', { rounds: 1, loop: { history: [] } });
  assert.equal(mem.loops.get('k')!.rounds, 1);
  const root = mkdtempSync(join(tmpdir(), 'jobs-b7b-rounds-bad-'));
  try {
    const file = join(root, 'rounds.json');
    for (const bad of ['', 'not json', '{"loops": 5}', '{"loops": {"k": {"rounds": "x"}}}', '[]']) {
      writeFileSync(file, bad);
      const s = newChatPushState(file);
      assert.equal(s.loops.get('k'), undefined, JSON.stringify(bad));
      s.loops.set('k', { rounds: 1, loop: { history: [] } });
      assert.equal(newChatPushState(file).loops.get('k')!.rounds, 1, 'writes a good file over a damaged one');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('old entries are dropped when the file is read (a worktree that went quiet for two weeks), and the saved loop keeps its history', { timeout: 60_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-b7b-rounds-old-'));
  try {
    const file = join(root, 'rounds.json');
    const now = Date.now();
    writeFileSync(file, JSON.stringify({ loops: { old: { rounds: 4, at: now - 15 * 86_400_000, loop: { history: [] } }, fresh: { rounds: 2, at: now - 1000, loop: { history: [[{ severity: 'blocking', file: 'a.ts', line: 1, problem: 'p', fix: 'f' }]], prevDiff: 'diff' } } } }));
    const s = newChatPushState(file);
    assert.equal(s.loops.get('old'), undefined);
    assert.equal(s.loops.get('fresh')!.rounds, 2);
    assert.equal(s.loops.get('fresh')!.loop.history.length, 1);
    assert.equal(s.loops.get('fresh')!.loop.prevDiff, 'diff');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
