// After an addressed review comment got J.O.B.S's MARKED reply, its thread is resolved with the GraphQL `resolveReviewThread`
// mutation. Never when the reply asks a question or disagrees (decided from the reply text plus the job's explicit flag). The live allow-list gains the mutation,
// bound to the threads of the ONE pull request the job is on: a thread of another PR is refused.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GuardedRunner, refusalFor } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { markWrite } from '../provenance/index.js';
import type { CommandResult } from '../wizard/types.js';
import { addressQuery } from '../handoff/dispatch.js';
import { PR_THREADS_READ_QUERY, RESOLVE_THREAD_MUTATION, replyAllowsResolve, resolveGrantFor, resolveMarkedThreads, type ThreadReply } from './resolveThreads.js';

const AGREE = markWrite('Fixed in the latest commit: the null check is added.', 'run-ABC-1-x');
const QUESTION = markWrite('Do you want this renamed everywhere, or only in this file?', 'run-ABC-1-x');
const DISAGREE = markWrite('I disagree: the current name matches the rest of the module, so I left it as it is.', 'run-ABC-1-x');

test('a marked, agreeing reply with the explicit flag resolves', { timeout: 20_000 }, () => {
  assert.deepEqual(replyAllowsResolve({ text: AGREE, resolve: true }), { ok: true });
});

test('A reply that reports the fix done resolves; the same words without it, or a deferral, do not', { timeout: 20_000 }, () => {
  assert.deepEqual(replyAllowsResolve({ text: markWrite('Done in a1b2c3d: the log runs in a useEffect keyed on error, so it fires once per failure rather than on every re-render.', 'run-ABC-1-x'), resolve: true }), { ok: true });
  assert.deepEqual(replyAllowsResolve({ text: markWrite('Moved the check into the hook instead of the render.', 'run-ABC-1-x'), resolve: true }), { ok: true });
  assert.equal(replyAllowsResolve({ text: markWrite('I used a hook rather than a memo.', 'run-ABC-1-x'), resolve: true }).ok, false, 'no done report: a hedge keeps it open');
  assert.equal(replyAllowsResolve({ text: markWrite('Done in a1b2c3d for the page; the shared hook comes in a follow-up.', 'run-ABC-1-x'), resolve: true }).ok, false, 'a deferral keeps it open');
});

test('a question, a disagreement, an unmarked reply, a missing or false flag, or an empty reply never resolves', { timeout: 20_000 }, () => {
  const no = (r: { text: string; resolve?: boolean }, why: RegExp): void => {
    const d = replyAllowsResolve(r);
    assert.equal(d.ok, false, r.text);
    assert.match((d as { why: string }).why, why, r.text);
  };
  no({ text: QUESTION, resolve: true }, /question/i);
  no({ text: DISAGREE, resolve: true }, /disagree|not agree|left it/i);
  no({ text: markWrite('Not sure this is needed, but I changed it anyway.', 'run-ABC-1-x'), resolve: true }, /disagree|unsure|not agree/i);
  no({ text: markWrite('Could you confirm the expected behaviour first.', 'run-ABC-1-x'), resolve: true }, /question|asks/i);
  no({ text: 'Fixed in the latest commit.', resolve: true }, /marker|marked/i);
  no({ text: AGREE }, /flag/i);
  no({ text: AGREE, resolve: false }, /flag/i);
  no({ text: markWrite('', 'run-ABC-1-x'), resolve: true }, /empty|marker|text/i);
});

// ---- the allow-list --------------------------------------------------------------------------------------------------------------------------------------

const gql = (id: string, extra: string[] = []): string[] => ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${RESOLVE_THREAD_MUTATION}`, '-F', `id=${id}`, ...extra];

test('the live allow-list: the resolve mutation needs the grant for the PR\'s threads; a thread of another PR, extra flags, or no grant are refused', { timeout: 20_000 }, () => {
  const grant = resolveGrantFor({ repo: 'acme/api', number: 7 }, ['PRRT_a', 'PRRT_b']);
  assert.equal(refusalFor('gh', gql('PRRT_a'), grant), undefined, 'a thread of this PR');
  assert.equal(refusalFor('gh', gql('PRRT_b'), grant), undefined);
  assert.match(refusalFor('gh', gql('PRRT_other'), grant) ?? '', /not a thread of the pull request/i, 'a thread of another PR is refused');
  assert.match(refusalFor('gh', gql('PRRT_a'), undefined) ?? '', /resolve/i, 'no grant: refused');
  assert.ok(refusalFor('gh', gql('PRRT_a', ['-F', 'x=1']), grant), 'another flag makes it another command');
  assert.ok(refusalFor('gh', ['api', 'graphql', '--hostname', 'github.com', '-f', 'query=mutation{resolveReviewThread(input:{threadId:"PRRT_a"}){thread{id}}}', '-F', 'id=PRRT_a'], grant), 'a different document is refused');
  assert.ok(refusalFor('gh', gql('PRRT_a;rm'), resolveGrantFor({ repo: 'acme/api', number: 7 }, ['PRRT_a;rm'])), 'a thread id that is not a plain node id is refused');
  // the grant does not unlock anything else
  assert.ok(refusalFor('gh', ['pr', 'merge', '7', '--repo', 'acme/api', '--merge', '--match-head-commit', 'a'.repeat(40)], grant));
});

test('the live allow-list: the PR threads READ query has its one shape, with no grant', { timeout: 20_000 }, () => {
  const read = ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${PR_THREADS_READ_QUERY}`, '-F', 'owner=acme', '-F', 'name=api', '-F', 'number=7'];
  assert.equal(refusalFor('gh', read), undefined);
  assert.ok(refusalFor('gh', [...read.slice(0, 9), '-F', 'number=7; drop']));
  assert.ok(!/mutation/i.test(PR_THREADS_READ_QUERY), 'the read is not a mutation');
});

// ---- the host ------------------------------------------------------------------------------------------------------------------------------------------

function fakeGh(threads: Array<{ id: string; isResolved?: boolean; last: string }>) {
  const ran: string[][] = [];
  const inner: CommandRunner = {
    async run(_c: string, args: string[]): Promise<CommandResult> {
      ran.push(args);
      if (args.some((a) => a.startsWith('query=query'))) {
        return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads.map((t) => ({ id: t.id, isResolved: t.isResolved ?? false, comments: { nodes: [{ body: t.last }] } })) } } } } }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } }), stderr: '' };
    },
  };
  return { ran, makeRunner: (grant?: ReturnType<typeof resolveGrantFor>) => new GuardedRunner(inner, grant) };
}
const resolved = (ran: string[][]): string[] => ran.filter((a) => a.includes(`query=${RESOLVE_THREAD_MUTATION}`)).map((a) => a[a.length - 1]!.replace('id=', ''));

test('resolveMarkedThreads: a marked agreeing reply that IS the last comment of its thread resolves it; a question and a disagreement stay open', { timeout: 20_000 }, async () => {
  const gh = fakeGh([{ id: 'PRRT_a', last: AGREE }, { id: 'PRRT_q', last: QUESTION }, { id: 'PRRT_d', last: DISAGREE }]);
  const replies: ThreadReply[] = [{ threadId: 'PRRT_a', text: AGREE, resolve: true }, { threadId: 'PRRT_q', text: QUESTION, resolve: true }, { threadId: 'PRRT_d', text: DISAGREE, resolve: true }];
  const out = await resolveMarkedThreads({ repo: 'acme/api', number: 7, replies }, { makeRunner: gh.makeRunner });
  assert.deepEqual(resolved(gh.ran), ['PRRT_a']);
  assert.match(out, /PRRT_a.*resolved/i);
  assert.match(out, /PRRT_q.*left open/i);
  assert.match(out, /PRRT_d.*left open/i);
});

test('resolveMarkedThreads: a thread of ANOTHER pull request is refused and never reaches gh; a reply that is not the last comment, or an already resolved thread, is left alone', { timeout: 20_000 }, async () => {
  const gh = fakeGh([{ id: 'PRRT_a', last: AGREE }, { id: 'PRRT_old', last: AGREE, isResolved: true }, { id: 'PRRT_late', last: 'Actually, one more thing.' }]);
  const out = await resolveMarkedThreads(
    { repo: 'acme/api', number: 7, replies: [{ threadId: 'PRRT_elsewhere', text: AGREE, resolve: true }, { threadId: 'PRRT_old', text: AGREE, resolve: true }, { threadId: 'PRRT_late', text: AGREE, resolve: true }] },
    { makeRunner: gh.makeRunner },
  );
  assert.deepEqual(resolved(gh.ran), [], 'nothing was resolved');
  assert.match(out, /PRRT_elsewhere.*not a thread of this pull request/i);
  assert.match(out, /PRRT_old.*already resolved/i);
  assert.match(out, /PRRT_late.*not the last comment|left open/i);
});

test('the guarded runner itself refuses a thread that is not on the grant even if the host were wrong', { timeout: 20_000 }, async () => {
  const gh = fakeGh([{ id: 'PRRT_a', last: AGREE }]);
  const runner = gh.makeRunner(resolveGrantFor({ repo: 'acme/api', number: 7 }, ['PRRT_a']));
  await assert.rejects(() => runner.run('gh', gql('PRRT_zzz')), /refused: .*not a thread of the pull request/i);
});

test('the address job no longer says "Do not resolve threads": it resolves through jobsResolveThreads, only after a marked agreeing reply, never on a question or disagreement', { timeout: 20_000 }, () => {
  const q = addressQuery('Dev - ABC-1', 'goal');
  assert.ok(!/Do not resolve threads/.test(q));
  assert.match(q, /jobsResolveThreads/);
  assert.match(q, /question|disagree/i);
  assert.match(q, /never (dismiss|merge)|Do not dismiss/i);
  const src = readFileSync(join(__dirname, '..', 'handoff', 'dispatch.ts'), 'utf8');
  assert.ok(!/Do not resolve threads/.test(src));
});
