// The live allow-list entry `update-branch` is bound to the person's click on that pull request, runs the
// protected-branch floor item on the head branch, and only for the person's own pull request. Never a rebase.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isMergeClick, isUpdateClick, mergeClickFromUi, updateClickFromUi } from '../github/mergeConsent.js';
import { GuardedRunner, refusalFor } from './allowList.js';

const REPO = 'ghe.example.test/acme/api';
const SHA = 'a'.repeat(40);
const click = (over: Partial<Parameters<typeof updateClickFromUi>[0]> = {}) => updateClickFromUi({ repo: REPO, number: 319, headSha: SHA, headRef: 'feat/x', own: true, ...over }, 1);
const CLI = ['pr', 'update-branch', '319', '--repo', REPO];
const API = ['api', '--method', 'PUT', '--hostname', 'ghe.example.test', 'repos/acme/api/pulls/319/update-branch'];

test('S5: update-branch without the person\'s click is refused, on both shapes', { timeout: 10_000 }, () => {
  assert.match(refusalFor('gh', CLI) ?? '', /click/);
  assert.match(refusalFor('gh', API) ?? '', /click/);
});

test('S5: with the click for THIS pull request it is allowed; for another number or repo it is not', { timeout: 10_000 }, () => {
  assert.equal(refusalFor('gh', CLI, click()), undefined);
  assert.equal(refusalFor('gh', API, click()), undefined);
  assert.ok(refusalFor('gh', ['pr', 'update-branch', '320', '--repo', REPO], click()), 'another number');
  assert.ok(refusalFor('gh', ['pr', 'update-branch', '319', '--repo', 'ghe.example.test/acme/other'], click()), 'another repo');
  assert.ok(refusalFor('gh', API.slice(0, 5).concat('repos/acme/api/pulls/320/update-branch'), click()), 'API: another number');
});

test('S5: never when the head branch is protected, never on a pull request that is not mine, never a rebase', { timeout: 10_000 }, () => {
  for (const head of ['main', 'develop', 'master', 'release/3.1']) assert.match(refusalFor('gh', CLI, click({ headRef: head })) ?? '', /protected/, head);
  assert.match(refusalFor('gh', CLI, click({ own: false })) ?? '', /own pull request/);
  assert.ok(refusalFor('gh', [...CLI, '--rebase'], click()), 'rebase');
});

test('S5: a merge click is not an update click and the reverse', { timeout: 10_000 }, () => {
  const m = mergeClickFromUi({ repo: REPO, number: 319, headSha: SHA }, 1);
  assert.equal(isUpdateClick(m), false);
  assert.equal(isMergeClick(click()), false);
  assert.equal(isUpdateClick({ ...click() }), false, 'a copy is not a click');
  assert.ok(refusalFor('gh', CLI, m as never), 'a merge click does not update a branch');
});

test('S5: a GuardedRunner holding the click runs it; one without refuses', { timeout: 10_000 }, async () => {
  const ran: string[][] = [];
  const inner = { run: async (_c: string, a: string[]) => (ran.push(a), { code: 0, stdout: '', stderr: '' }) };
  await new GuardedRunner(inner, click() as never).run('gh', CLI);
  assert.equal(ran.length, 1);
  await assert.rejects(new GuardedRunner(inner).run('gh', CLI), /refused/);
});
