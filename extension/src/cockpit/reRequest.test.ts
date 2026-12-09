//

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapPrNode } from '../github/client.js';
import { Gh, reRequestArgs } from '../github/gh.js';
import { GuardedRunner, refusalFor } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { factsOfOpenPr } from '../viewers/prSource.js';
import { changesAddressed, deriveRow, type PrFacts } from '../viewers/prModel.js';
import { RE_REQUEST_RETRY_MS, reRequestsDue, rememberAsk } from './reRequest.js';

const REPO = 'ghe.example.test/acme/widget-api';
const ME = 'alice-dev';
const OLD = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const NOW = Date.parse('2026-11-02T15:00:00Z');

function facts(over: Partial<PrFacts> = {}): PrFacts {
  return {
    number: 71,
    title: '[ABC-1] x',
    author: ME,
    url: 'u',
    createdAt: '2026-10-21T10:00:00Z',
    headSha: HEAD,
    headRef: 'feature/ABC-1',
    draft: false,
    requested: [],
    // The field case: the change request on an older head, asked twice; the author pushed after it.
    reviews: [
      { user: 'dave', state: 'changes_requested', commit: OLD, at: '2026-10-29T14:54:13Z' },
      { user: 'dave', state: 'changes_requested', commit: OLD, at: '2026-11-02T09:52:51Z' },
    ],
    checks: [{ name: 'check', conclusion: 'success' }],
    commentCount: 0,
    mergeable: true,
    mergeableState: 'blocked',
    lastCommitAt: '2026-11-02T10:55:54Z',
    ...over,
  };
}

test('a change request answered with commits after it reads "Waiting on reviews", and the reviewer is to be asked again', () => {
  assert.deepEqual(changesAddressed(facts().reviews, [], HEAD, undefined), { addressed: true, reRequest: ['dave'] });
  const row = deriveRow(facts(), REPO, ME, undefined, NOW);
  assert.equal(row.review, 'pending');
  assert.deepEqual([row.changesAddressed, row.reRequest], [true, ['dave']]);
  assert.equal(row.state?.id, 'waiting-on-reviews');
  assert.match(row.state?.reason ?? '', /the requested changes were pushed; dave is being asked to review again/);
  assert.ok(!row.attention.includes('changes requested'));
});

test('already asked again (the field case of three of the four pull requests): waiting on the review, nobody to ask', () => {
  const row = deriveRow(facts({ requested: ['dave'] }), REPO, ME, undefined, NOW);
  assert.deepEqual([row.review, row.changesAddressed, row.reRequest], ['pending', true, undefined]);
  assert.match(row.state?.reason ?? '', /waiting for the new review/);
});

test('no commit since the change request: still "Changes requested" (the author owes the change)', () => {
  const still = facts({ headSha: OLD, lastCommitAt: '2026-10-28T14:23:28Z' });
  assert.deepEqual(changesAddressed(still.reviews, [], OLD, still.lastCommitAt), { addressed: false, reRequest: [] });
  const row = deriveRow(still, REPO, ME, undefined, NOW);
  assert.equal(row.state?.id, 'changes-requested');
  assert.equal(row.changesAddressed, undefined);
});

test('an approval needs no new review: only the reviewers who requested changes are asked; a later approval answers a change request', () => {
  const two = facts({ reviews: [{ user: 'carol', state: 'approved', commit: OLD, at: '2026-10-29T10:00:00Z' }, ...facts().reviews] });
  assert.deepEqual(changesAddressed(two.reviews, [], HEAD, undefined)?.reRequest, ['dave']);
  const approvedAfter = [...facts().reviews, { user: 'dave', state: 'approved', commit: HEAD, at: '2026-11-02T12:00:00Z' }];
  assert.equal(changesAddressed(approvedAfter, [], HEAD, undefined), undefined);
});

test('two reviewers asked for changes and only one was answered: the pull request still owes changes', () => {
  const mixed = [{ user: 'dave', state: 'changes_requested', commit: OLD }, { user: 'erin', state: 'changes_requested', commit: HEAD }];
  assert.deepEqual(changesAddressed(mixed, [], HEAD, undefined), { addressed: false, reRequest: [] });
});

test('without the review\'s commit (an older listing), the times decide: a commit after the request answers it', () => {
  const r = [{ user: 'dave', state: 'CHANGES_REQUESTED', at: '2026-11-02T09:52:51Z' }];
  assert.equal(changesAddressed(r, [], HEAD, '2026-11-02T10:55:54Z')?.addressed, true);
  assert.equal(changesAddressed(r, [], HEAD, '2026-11-02T09:00:00Z')?.addressed, false);
  assert.equal(changesAddressed(r, [], HEAD, undefined)?.addressed, false, 'unknown times never count as answered');
});

test('the GraphQL listing carries each review\'s commit through to the row', () => {
  const node = {
    number: 71, title: '[ABC-1] x', url: 'u', createdAt: '2026-10-21T10:00:00Z', isDraft: false, headRefName: 'feature/ABC-1', headRefOid: HEAD,
    author: { login: ME },
    latestOpinionatedReviews: { nodes: [{ author: { login: 'dave' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-11-02T09:52:51Z', commit: { oid: OLD } }] },
    commits: { nodes: [{ commit: { committedDate: '2026-11-02T10:55:54Z', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
  };
  const pr = mapPrNode(node, ME);
  assert.equal(pr.latestDecisive[0]!.commit, OLD);
  const row = deriveRow(factsOfOpenPr(pr), REPO, ME, undefined, NOW);
  assert.deepEqual([row.changesAddressed, row.reRequest], [true, ['dave']]);
});

test('the re-request is due once per head, for my non-draft pull request with CI passing (or none); a new push asks again', () => {
  const row = deriveRow(facts(), REPO, ME, undefined, NOW);
  const due = reRequestsDue([row], {}, NOW);
  assert.deepEqual(due, [{ repo: REPO, number: 71, head: HEAD, logins: ['dave'] }]);
  const memo = rememberAsk({}, due[0]!, NOW);
  assert.deepEqual(reRequestsDue([row], memo, NOW + 60_000), [], 'asked at this head: not again (even if they took themselves off)');
  assert.equal(reRequestsDue([{ ...row, headSha: 'c'.repeat(40) }], memo, NOW).length, 1, 'a new head asks again');
  assert.deepEqual(reRequestsDue([{ ...row, ci: 'pending' }], {}, NOW), [], 'not while CI runs');
  assert.deepEqual(reRequestsDue([{ ...row, ci: 'failing' }], {}, NOW), [], 'not while CI fails');
  assert.equal(reRequestsDue([{ ...row, ci: 'none' }], {}, NOW).length, 1, 'a repository with no checks');
  assert.deepEqual(reRequestsDue([{ ...row, draft: true }], {}, NOW), []);
  assert.deepEqual(reRequestsDue([{ ...row, mine: false }], {}, NOW), [], 'never on someone else\'s pull request');
});

test('a failed ask is tried again after the retry wait, not at every redraw', () => {
  const row = deriveRow(facts(), REPO, ME, undefined, NOW);
  const memo = rememberAsk({}, reRequestsDue([row], {}, NOW)[0]!, NOW, 'HTTP 422');
  assert.deepEqual(reRequestsDue([row], memo, NOW + 1000), []);
  assert.equal(reRequestsDue([row], memo, NOW + RE_REQUEST_RETRY_MS).length, 1);
});

test('the ask is `gh pr edit <n> --repo R --add-reviewer <logins>`: on the allow-list, a bad login is refused, gh\'s words come back', async () => {
  const args = reRequestArgs(REPO, 71, ['dave', 'erin']);
  assert.deepEqual(args, ['pr', 'edit', '71', '--repo', REPO, '--add-reviewer', 'dave,erin']);
  assert.equal(refusalFor('gh', args), undefined);
  assert.throws(() => reRequestArgs(REPO, 71, ['--body=x']), /not a list of GitHub logins/);
  assert.throws(() => reRequestArgs(REPO, 71, []), /refused/);
  const ran: string[][] = [];
  let code = 0;
  const inner: CommandRunner = { run: async (c, a) => (ran.push([c, ...a]), { code, stdout: '', stderr: code ? 'GraphQL: Could not resolve to a User' : '' }) };
  const gh = new Gh({ runner: new GuardedRunner(inner) });
  assert.deepEqual(await gh.requestReviewers(REPO, 71, ['dave']), { ok: true });
  assert.deepEqual(ran.at(-1), ['gh', 'pr', 'edit', '71', '--repo', REPO, '--add-reviewer', 'dave']);
  code = 1;
  const failed = await gh.requestReviewers(REPO, 71, ['dave']);
  assert.equal(failed.ok, false);
  assert.match((failed as { reason: string }).reason, /Could not resolve to a User/);
});
