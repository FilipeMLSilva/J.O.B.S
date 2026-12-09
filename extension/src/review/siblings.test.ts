//
import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mentionsKey, siblingPrs, unifiedGoal, type PrCandidate } from './siblings.js';

const pr = (repo: string, number: number, over: Partial<PrCandidate> = {}): PrCandidate => ({ repo, number, title: 'Something', headRef: 'feature/x', ...over });
const A = 'ghe.example.test/acme/widget-api';
const B = 'ghe.example.test/acme/widget-web';
const C = 'ghe2.example.test/acme/widget-mobile';

test('C3 the key is found in the title, the branch or the description, and only as a whole key', () => {
  assert.equal(mentionsKey('ABC-1', '[ABC-1] Add retries'), true);
  assert.equal(mentionsKey('ABC-1', 'feature/ABC-1-retries'), true);
  assert.equal(mentionsKey('ABC-1', 'abc-1: lower case'), true);
  assert.equal(mentionsKey('ABC-1', 'Part of ABC-1.'), true);
  assert.equal(mentionsKey('ABC-1', '[ABC-12] other'), false, 'ABC-12 is not ABC-1');
  assert.equal(mentionsKey('ABC-1', 'feature/XABC-1'), false);
  assert.equal(mentionsKey('ABC-1', undefined), false);
  assert.equal(mentionsKey('not a key', 'not a key'), false);
});

test('C3 siblings come from the title, the branch and the body of the listing, in listing order', () => {
  const pool = [
    pr(A, 1, { title: '[ABC-1] api part' }),
    pr(B, 2, { title: 'web part', headRef: 'feature/ABC-1-web' }),
    pr(B, 3, { title: 'mobile', body: 'Closes ABC-1 together with the api change.' }),
    pr(A, 4, { title: '[ABC-12] other ticket' }),
    pr(B, 5, { title: 'unrelated' }),
  ];
  assert.deepEqual(siblingPrs('ABC-1', pool).map((p) => `${p.repo}#${p.number}`), [`${A}#1`, `${B}#2`, `${B}#3`]);
  assert.deepEqual(siblingPrs('ABC-9', pool), []);
});

test('C3 across hosts: the search hits of another host join the listing, and a PR in both is counted once', () => {
  const pool = [pr(A, 1, { title: '[ABC-1] api' })];
  const hits = [pr(C, 7, { title: '[ABC-1] mobile' }), pr(A, 1, { title: '[ABC-1] api' }), pr('GHE.EXAMPLE.TEST/acme/widget-api', 1)];
  const out = siblingPrs('ABC-1', pool, hits);
  assert.deepEqual(out.map((p) => `${p.repo}#${p.number}`), [`${A}#1`, `${C}#7`]);
  // The same number in different repos or hosts is not the same PR.
  assert.equal(siblingPrs('ABC-1', [pr(A, 1, { title: 'ABC-1' }), pr(C, 1, { title: 'ABC-1' })]).length, 2);
});

test('C3 the handoff goal lists every PR with its host and number, grouped per repo, capped to whole references', async () => {
  const { prRefsOf } = await import('../handoff/context.js');
  assert.equal(unifiedGoal([pr(A, 1), pr(C, 7)]), `${A}#1 ${C}#7`);
  assert.equal(unifiedGoal([pr(A, 1), pr(C, 7), pr(A, 2), pr(A, 1)]), `${A}#1,2 ${C}#7`, 'grouped in first-seen order, a duplicate once');
  // The field case: 25 PRs over 15 repos of one host all fit; the old 300-character cap kept 6.
  const repos = Array.from({ length: 15 }, (_, i) => `ghe-enterprise.example.test/acme/service-repo-${i}`);
  const many = Array.from({ length: 25 }, (_, i) => pr(repos[i % 15]!, 100 + i));
  const goal = unifiedGoal(many);
  assert.equal(prRefsOf(goal).length, 25);
  assert.deepEqual(new Set(prRefsOf(goal).map((r) => `${r.repo}#${r.number}`)), new Set(many.map((p) => `${p.repo}#${p.number}`)));
  // A cap that cannot hold them all keeps whole references only.
  const capped = unifiedGoal(many, 300);
  assert.ok(capped.length <= 300);
  assert.ok(capped.split(' ').every((r) => /#\d+(,\d+)*$/.test(r)), 'only whole references');
  assert.ok(prRefsOf(capped).length >= 5 && prRefsOf(capped).length < 25);
});
