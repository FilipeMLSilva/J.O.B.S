// The approved plan, structured plus text, is kept in run storage (`<storage>/runs/<KEY>/plan.json`) and read by every consumer through ONE store:
// the PR review of J.O.B.S work (a foreign pull request gets none), Self mode, the tests question and the chat push.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FilePlanStore, MemoryPlanStore, planForReview, type StoredPlan } from './planStore.js';

const T = { timeout: 30_000 };
const PLAN: StoredPlan = {
  key: 'SHOP-1',
  text: '## Files\n- a',
  structured: { plan: '## Files\n- a', items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 }], criteriaMapping: [{ criterion: 1, items: ['a'] }], capabilities: ['edit.worktree'], risks: [] },
  approvedAt: 1_700_000_000_000,
};
const tmp = (): string => mkdtempSync(join(tmpdir(), 'jobs-planstore-'));

test('the file store round-trips a plan, structured and text, under runs/<KEY>/plan.json, and leaves no temp file', T, async () => {
  const dir = tmp();
  try {
    const s = new FilePlanStore(dir);
    assert.equal(await s.read('SHOP-1'), undefined);
    await s.save(PLAN);
    assert.deepEqual(await new FilePlanStore(dir).read('shop-1'), PLAN, 'a new store object (a restart) reads the same plan, key case-insensitively');
    assert.ok(existsSync(join(dir, 'runs', 'SHOP-1', 'plan.json')));
    assert.deepEqual(readdirSync(join(dir, 'runs', 'SHOP-1')), ['plan.json']);
    await s.save({ ...PLAN, text: 'newer' });
    assert.equal((await s.read('SHOP-1'))?.text, 'newer', 'a later approval replaces the earlier one');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing, empty, damaged or wrong-shaped file is no plan, never an error', T, async () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, 'runs', 'SHOP-1'), { recursive: true });
    const f = join(dir, 'runs', 'SHOP-1', 'plan.json');
    for (const body of ['', '{not json', '[]', '{"key":"SHOP-1"}', '{"key":"SHOP-1","text":"","approvedAt":1}']) {
      writeFileSync(f, body);
      assert.equal(await new FilePlanStore(dir).read('SHOP-1'), undefined, body);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hostile key cannot leave the runs folder', T, async () => {
  const dir = tmp();
  try {
    const s = new FilePlanStore(dir);
    await s.save({ ...PLAN, key: '../../evil' });
    assert.ok(!existsSync(join(dir, '..', 'evil')) && !existsSync(join(dir, 'evil')));
    assert.deepEqual(readdirSync(join(dir, 'runs')).length, 1);
    assert.equal((await s.read('../../evil'))?.text, PLAN.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planForReview: the plan of a J.O.B.S-delivered (or your own) pull request is given; a foreign pull request gets none; no plan, none', T, async () => {
  const s = new MemoryPlanStore();
  await s.save(PLAN);
  assert.equal(await planForReview(s, 'SHOP-1', 'jobs'), PLAN.text);
  assert.equal(await planForReview(s, 'SHOP-1', 'own'), PLAN.text);
  assert.equal(await planForReview(s, 'SHOP-1', 'foreign'), undefined, 'a foreign pull request is judged on the ticket and the criteria alone');
  assert.equal(await planForReview(s, 'SHOP-2', 'jobs'), undefined);
  assert.equal(await planForReview(s, 'PR-7', 'jobs'), undefined, 'a keyless pull request has no run');
  assert.equal(await planForReview(undefined, 'SHOP-1', 'jobs'), undefined);
});
