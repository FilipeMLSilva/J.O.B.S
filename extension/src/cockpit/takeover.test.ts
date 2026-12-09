// the takeovers store, and which branch a takeover continues.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileTakeoverStore, MemoryTakeoverStore, Takeovers } from './takeover.js';
import { namesTicket, pickTakeoverBranch } from '../devagent/pipeline/takeover.js';
import { pipelineGitRefusal } from '../devagent/pipeline/gitOps.js';

test('a takeover is marked, read (any case) and cleared; the file keeps it across a reload', () => {
  const t = new Takeovers(new MemoryTakeoverStore(), () => 7);
  t.mark('abc-1', 'bob-dev');
  assert.deepEqual(t.pending('ABC-1'), { from: 'bob-dev', at: 7 });
  t.done('Abc-1');
  assert.equal(t.pending('ABC-1'), undefined);
  const dir = mkdtempSync(join(tmpdir(), 'jobs-takeover-'));
  try {
    new Takeovers(new FileTakeoverStore(dir)).mark('ABC-2', null);
    assert.equal(new Takeovers(new FileTakeoverStore(dir)).pending('ABC-2')!.from, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a branch names the ticket only with the key as a whole word', () => {
  for (const b of ['feature/ABC-12-x', 'ABC-12', 'bugfix/abc-12_fix', 'users/bob/ABC-12', 'ABC-12.wip']) assert.ok(namesTicket(b, 'ABC-12'), b);
  for (const b of ['feature/ABC-123-x', 'XABC-12', 'main', 'ABC-1']) assert.ok(!namesTicket(b, 'ABC-12'), b);
});

test("the branch taken over: the pattern's when it is on origin, else the only one, else the first by name (the others are named)", () => {
  const heads = ['main', 'feature/ABC-12-old', 'bugfix/ABC-12-fix', 'feature/ABC-123-other'];
  assert.deepEqual(pickTakeoverBranch(heads, 'ABC-12', 'feature/ABC-12-old'), { branch: 'feature/ABC-12-old', others: ['bugfix/ABC-12-fix'] });
  assert.deepEqual(pickTakeoverBranch(heads, 'ABC-12', 'feature/ABC-12-new'), { branch: 'bugfix/ABC-12-fix', others: ['feature/ABC-12-old'] });
  assert.deepEqual(pickTakeoverBranch(['main', 'ABC-12'], 'ABC-12'), { branch: 'ABC-12', others: [] });
  assert.equal(pickTakeoverBranch(['main'], 'ABC-12'), undefined);
});

test("the pipeline may list the remote's branch names (read only), and nothing more with ls-remote", () => {
  assert.equal(pipelineGitRefusal(['ls-remote', '--heads', 'origin']), undefined);
  assert.ok(pipelineGitRefusal(['ls-remote', '--heads', 'upstream']));
  assert.ok(pipelineGitRefusal(['ls-remote', 'origin']));
  // the local branch names and a commit count, read only, in exact shapes.
  assert.equal(pipelineGitRefusal(['for-each-ref', '--format=%(refname:short)', 'refs/heads']), undefined);
  assert.equal(pipelineGitRefusal(['rev-list', '--count', 'origin/main..origin/feature/ABC-1-x']), undefined);
  for (const bad of [['rev-list', '--count', '--all'], ['rev-list', '--count', 'main...x'], ['rev-list', '--count', 'main..-x'], ['for-each-ref', 'refs/heads'], ['rev-list', 'main..x']]) assert.ok(pipelineGitRefusal(bad), bad.join(' '));
});

test('Takeover this branch names the branch: it wins when it exists, whatever it is called; else the usual pick', () => {
  const heads = ['feature/ABC-1-api', 'feature/ABC-1-web', 'carol/spike'];
  assert.deepEqual(pickTakeoverBranch(heads, 'ABC-1', 'feature/ABC-1-api', 'feature/ABC-1-web'), { branch: 'feature/ABC-1-web', others: ['feature/ABC-1-api'] });
  assert.equal(pickTakeoverBranch(heads, 'ABC-1', undefined, 'carol/spike')!.branch, 'carol/spike');
  assert.equal(pickTakeoverBranch(heads, 'ABC-1', 'feature/ABC-1-api', 'gone/branch')!.branch, 'feature/ABC-1-api');
});
