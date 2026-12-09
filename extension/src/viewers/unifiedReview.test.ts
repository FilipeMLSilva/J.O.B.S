// C3: ONE review for a ticket that spans several repositories. A single PR keeps the usual behaviour.
import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrCandidate } from '../review/siblings.js';
import { fromConfirm } from './approvals.js';
import { PrActions } from './prActions.js';
import { deriveRow, type PrFacts } from './prModel.js';
import { PrSource, repoTargets } from './prSource.js';
import type { ReviewDrafter } from './reviewDrafter.js';
import { MemorySeenStore } from './seenStore.js';
import type { PrListing } from './types.js';
import { DeepReviews } from '../review/deepReview.js';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const A = 'ghe.example.test/acme/widget-api';
const B = 'ghe.example.test/acme/widget-web';
const C = 'ghe2.example.test/acme/widget-mobile';

function facts(number: number, title: string, headRef = 'feature/x', body?: string): PrFacts {
  return { number, title, author: 'bob-dev', url: `https://x/${number}`, createdAt: '2026-10-19T12:00:00Z', headSha: 'a'.repeat(40), headRef, draft: false, requested: [], reviews: [], checks: [], commentCount: 0, mergeable: true, mergeableState: 'clean', ...(body ? { body } : {}) };
}
function listing(): PrListing {
  const row = (repo: string, f: PrFacts) => deriveRow(f, repo, 'alice-dev', undefined, NOW);
  return {
    me: 'alice-dev',
    fetchedAt: NOW,
    groups: [
      { repo: A, rows: [row(A, facts(1, '[ABC-1] api part')), row(A, facts(4, '[ABC-2] another ticket')), row(A, facts(9, 'Solo change', 'feature/ABC-3-solo'))] },
      { repo: B, rows: [row(B, facts(2, 'web part', 'feature/ABC-1-web')), row(B, facts(3, 'mobile part', 'x', 'Part of ABC-1'))] },
    ],
  };
}

function rig(opts: { search?: PrCandidate[] | Error; noUnified?: boolean; approve?: boolean; background?: (key: string, prs: PrCandidate[]) => Promise<{ message: string }> } = {}) {
  const questions: string[] = [];
  const drafts: number[] = [];
  const opened: { key: string; prs: string[] }[] = [];
  const searched: string[] = [];
  const posted: { kind: string; repo: string; number: number; key?: string }[] = [];
  const drafter: ReviewDrafter = {
    draft: async (t) => (drafts.push(t.number), { kind: 'awaiting_approval', decisionId: `d${t.number}`, body: 'b' }),
    stage: async () => ({ kind: 'staged', decisionId: 'x' }),
    post: async () => ({ posted: true }),
  };
  const actions = new PrActions({
    source: new PrSource({
      apiFor: () =>
        ({
          get: async (path: string) => {
            const n = Number(/pulls\/(\d+)/.exec(path)?.[1]);
            const row = listing().groups.flatMap((g) => g.rows).find((x) => x.number === n);
            return { status: 200, body: { title: row?.title ?? '', head: { ref: row?.headRef ?? '', sha: 'a'.repeat(40) }, base: { ref: 'main' }, user: { login: 'bob-dev' }, state: 'open' } };
          },
        }) as never,
      now: () => NOW,
    }),
    targets: () => repoTargets([A, B]),
    drafter,
    approvals: fromConfirm({ confirm: async (title) => (questions.push(title), opts.approve === true) }),
    seen: new MemorySeenStore(),
    trace: () => undefined,
    now: () => NOW,
    onPosted: (p) => void posted.push(p),
    ...(opts.noUnified
      ? {}
      : {
          unified: {
            search: async (key: string) => {
              searched.push(key);
              if (opts.search instanceof Error) throw opts.search;
              return (opts.search ?? []).filter((p) => p.title.includes(key));
            },
            open: async (key: string, prs: PrCandidate[]) => void opened.push({ key, prs: prs.map((p) => `${p.repo}#${p.number}`) }),
            ...(opts.background ? { background: opts.background } : {}),
          },
        }),
  });
  actions.restore(listing());
  return { actions, drafts, opened, searched, posted, questions };
}

test('C3 a Review on a PR whose ticket spans three repos opens ONE chat for the ticket, with every PR, and drafts nothing per PR', async () => {
  const r = rig();
  const out = await r.actions.dispatchReview(A, 1);
  assert.equal(out.status, 'unified');
  assert.equal(r.opened.length, 1, 'one dispatch, not one per PR');
  assert.equal(r.opened[0]!.key, 'ABC-1');
  assert.deepEqual(r.opened[0]!.prs, [`${A}#1`, `${B}#2`, `${B}#3`], 'title, branch and body are all found');
  assert.deepEqual(r.drafts, [], 'no per-PR draft was made');
  // one short line: how many, the chat, and short names (no hosts, no wall of references).
  assert.equal(out.message, 'Reviewing 3 pull requests of ABC-1 in the chat Review - ABC-1: widget-api#1, widget-web#2, widget-web#3.');
});

test('C3 the same one dispatch whichever sibling you start from', async () => {
  for (const [repo, n] of [[A, 1], [B, 2], [B, 3]] as const) {
    const r = rig();
    assert.equal((await r.actions.dispatchReview(repo, n)).status, 'unified', `${repo}#${n}`);
    assert.equal(r.opened.length, 1);
    assert.equal(r.opened[0]!.prs.length, 3);
  }
});

test('M-6 a single PR is the same task chat: Review - <KEY> with that one PR, nothing drafted per PR', async () => {
  const r = rig();
  const out = await r.actions.dispatchReview(A, 9);
  assert.equal(out.status, 'unified');
  assert.deepEqual(r.opened, [{ key: 'ABC-3', prs: [`${A}#9`] }]);
  assert.deepEqual(r.drafts, []);
  assert.equal((await rig().actions.siblingsOf(A, 4)).prs.length, 1, 'ABC-2 has no sibling');
});

test('M-6 no ticket key resolves: Review - PR-n with that PR alone (the only fallback)', async () => {
  const r = rig();
  r.actions.listing!.groups[0]!.rows.push(deriveRow(facts(77, 'Tidy up the build', 'chore/tidy'), A, 'alice-dev', undefined, NOW));
  const out = await r.actions.dispatchReview(A, 77);
  assert.equal(out.status, 'unified');
  assert.deepEqual(r.opened, [{ key: 'PR-77', prs: [`${A}#77`] }]);
});

test('M-6 clicking Review from a second PR of the same ticket dispatches the SAME key (so the chat and the one ledger row are reused)', async () => {
  const r = rig();
  await r.actions.dispatchReview(A, 1);
  await r.actions.dispatchReview(B, 2);
  assert.deepEqual(r.opened.map((o) => o.key), ['ABC-1', 'ABC-1']);
  assert.deepEqual(r.opened[0]!.prs, r.opened[1]!.prs, 'the same PR set whichever PR was clicked');
  assert.equal(r.drafts.length, 0, 'never per PR');
});

test('M-6 a host that never wired the chat review (headless) still drafts directly, and `single` is the direct draft', async () => {
  const old = rig({ noUnified: true });
  assert.equal((await old.actions.dispatchReview(A, 1)).status, 'draft_ready');
  assert.deepEqual(old.drafts, [1]);
  const forced = rig();
  assert.equal((await forced.actions.dispatchReview(A, 1, { single: true })).status, 'draft_ready');
  assert.deepEqual(forced.searched, []);
  assert.equal(forced.opened.length, 0);
});

test('M-6 postFromChat: the text settled in the chat is staged and goes through the usual approval; declined posts nothing, nothing is posted without it', async () => {
  const r = rig();
  const out = await r.actions.postFromChat(A, 1, 'Part 1 of 3 looks right.', 'approve');
  assert.equal(out.status, 'declined', 'the approval port (confirm -> false) decides, and it declined');
  assert.equal((await r.actions.postFromChat(A, 1, '   ', 'approve')).status, 'error');
});

test('A post the person approved in the chat\'s own card is not asked again in a modal; it posts with that verdict', async () => {
  const r = rig();
  const out = await r.actions.postFromChat(A, 1, 'Part 1 of 3 looks right.', 'request-changes', { approvedInChat: true });
  assert.equal(out.status, 'posted', 'the declining approval port was never asked');
  assert.equal(out.status === 'posted' && out.verdict, 'request-changes');
});

test('The Verdict card\'s own button posts at once, with that verdict', async () => {
  const r = rig();
  assert.equal((await r.actions.postFromChat(A, 1, 'Part 1 of 3 looks right.', 'approve')).status, 'declined', 'the draft is held');
  assert.equal((await r.actions.approveAndPost(A, 1, 'request-changes', { by: 'person' })).status, 'declined', 'any other path still asks');
  const out = await r.actions.approveAndPost(A, 1, 'request-changes', { by: 'person', onCard: true });
  assert.equal(out.status === 'posted' && out.verdict, 'request-changes', 'the declining approval port was never asked');
});

test('jobs_postReview shows its card in the chat (the exact text and verdict), and none when posts are automatic', async () => {
  const { postReview } = await import('../lmtools/core.js');
  const c = postReview.confirmation!({ repo: 'acme/api', number: 4, verdict: 'approve', body: 'Looks right.' });
  assert.equal(c.title, 'Post the review on acme/api#4: Approve');
  assert.match(c.message, /Verdict: \*\*Approve\*\* \(never a merge\)\.\n\nLooks right\./);
  assert.equal(postReview.skipConfirmation!({ postReviewAutomatic: () => true } as never), true);
  assert.equal(postReview.skipConfirmation!({} as never), false);
});

test('C3 cross-host: a search hit on another host joins the review; a failed search leaves the listing to decide', async () => {
  const hit: PrCandidate = { repo: C, number: 7, title: '[ABC-1] mobile' };
  const r = rig({ search: [hit, { repo: A, number: 1, title: '[ABC-1] api part' }] });
  await r.actions.dispatchReview(B, 2);
  assert.deepEqual(r.opened[0]!.prs, [`${A}#1`, `${B}#2`, `${B}#3`, `${C}#7`]);
  assert.deepEqual(r.searched, ['ABC-1']);
  const broken = rig({ search: new Error('gh search is not usable here') });
  assert.equal((await broken.actions.dispatchReview(A, 1)).status, 'unified', 'the listing alone still finds the siblings');
  assert.equal(broken.opened[0]!.prs.length, 3);
  // The search alone can make a ticket multi-repo when the listing shows only one of its PRs.
  const none = rig({ search: [hit] });
  assert.deepEqual((await none.actions.dispatchReview(A, 9)).prs, [`${A}#9`], 'ABC-3 has no search hit: its one PR');
  const viaSearch = rig({ search: [{ repo: C, number: 8, title: '[ABC-3] mobile' }] });
  assert.equal((await viaSearch.actions.dispatchReview(A, 9)).status, 'unified');
  assert.deepEqual(viaSearch.opened[0]!.prs, [`${A}#9`, `${C}#8`]);
});

test('a posted review moves the PR to Watching at once (your activity is now) and tells the host, with the ticket key, so it clears the Review ready rows', async () => {
  const { classifyPr } = await import('../queue/states.js');
  const r = rig({ approve: true });
  const before = r.actions.listing!.groups.flatMap((g) => g.rows).find((x) => x.number === 1)!;
  assert.equal(classifyPr(before, { now: NOW, me: 'alice-dev' }).group, 'needs-you', 'not reviewed yet: Needs review');
  const out = await r.actions.postFromChat(A, 1, 'Part 1 of 3 looks right.', 'approve');
  assert.equal(out.status, 'posted');
  assert.deepEqual(r.posted, [{ kind: 'review-post', repo: A, number: 1, key: 'ABC-1' }]);
  const after = r.actions.listing!.groups.flatMap((g) => g.rows).find((x) => x.number === 1)!;
  assert.equal(after.myActivityAt, new Date(NOW).toISOString());
  const s = classifyPr(after, { now: NOW, me: 'alice-dev' });
  assert.equal(s.group, 'watching');
  assert.equal(s.id, 'reviewed');
  // A declined post changes nothing and tells nobody.
  const d = rig();
  await d.actions.postFromChat(A, 1, 'x', 'approve');
  assert.deepEqual(d.posted, []);
  assert.equal(d.actions.listing!.groups.flatMap((g) => g.rows).find((x) => x.number === 1)!.myActivityAt, undefined);
});

test('siblingsOfKey: every open PR of a known key, from the listing and the search; a slow search is cut off and the listing answers', async () => {
  const hit: PrCandidate = { repo: C, number: 7, title: '[ABC-1] mobile' };
  const r = rig({ search: [hit] });
  assert.deepEqual((await r.actions.siblingsOfKey('ABC-1')).map((p) => `${p.repo}#${p.number}`), [`${A}#1`, `${B}#2`, `${B}#3`, `${C}#7`]);
  const slow = rig();
  (slow.actions as unknown as { deps: { unified: { search: () => Promise<PrCandidate[]> } } }).deps.unified.search = () => new Promise(() => undefined);
  assert.deepEqual((await slow.actions.siblingsOfKey('ABC-1', { searchMs: 20 })).map((p) => p.number), [1, 2, 3]);
});

test('A repo named without its host is placed on its own host (the listing, the configured repos, else their one host)', () => {
  const r = rig();
  assert.equal(r.actions.qualifyRepo('acme/widget-api'), A, 'listed');
  assert.equal(r.actions.qualifyRepo('ACME/Widget-Web'), B, 'case does not matter');
  assert.equal(r.actions.qualifyRepo('acme/other'), 'ghe.example.test/acme/other', 'not listed: the one host the configured repos are on');
  assert.equal(r.actions.qualifyRepo(C), C, 'a repo that names its host is left as it is');
  assert.equal(r.actions.qualifyRepo('not a repo'), 'not a repo');
});

test('Review runs the in-depth review in the BACKGROUND: no chat opens, nothing is asked before the verdict, and each PR gets its Verdict card draft', async () => {
  let deep!: DeepReviews;
  const r = rig({ approve: true, background: async (key, prs) => (deep.start(key, prs), { message: `in the background: ${key}` }) });
  const met = JSON.stringify({ criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'src/a.ts:3 does it' }], findings: [], intent: { match: 'yes', summary: 'as asked' }, edgeCases: [] });
  deep = new DeepReviews({
    ticket: async () => ({ title: 'api part', description: 'Do it.' }),
    criteria: async () => ['ACC-1: it is done'],
    research: async () => '',
    diff: async () => 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+x\n',
    integration: async () => ({ checkoutRoots: ['root'], checkoutFiles: [{ path: 'src/a.ts', content: 'x' }], integration: [], summary: 'checked out', checks: { ok: true } }),
    ask: async () => met,
    hold: async (d) => {
      const out = await r.actions.holdDeepDraft(d);
      if (!out.ok) throw new Error(out.message);
    },
    trace: () => undefined,
  });
  const out = await r.actions.dispatchReview(A, 1);
  assert.equal(out.status, 'background');
  assert.deepEqual(r.opened, [], 'no chat opened');
  assert.deepEqual(out.prs, [`${A}#1`, `${B}#2`, `${B}#3`], 'every PR of the ticket, one review');
  const st = (await deep.wait('ABC-1'))!;
  assert.equal(st.status, 'done');
  assert.deepEqual(r.questions, [], 'nothing was asked before the verdict');
  const post = r.actions.pendingPost(B, 2)!;
  assert.equal(post.proposed?.verdict, 'approve');
  assert.match(post.body, /\*\*Review of ABC-1: api part\*\* \(acme\/widget-web#2\)/);
  assert.deepEqual(r.drafts, [], 'not the old one-call draft');
  // The one question is the verdict.
  assert.equal((await r.actions.approveAndPost(B, 2)).status, 'posted');
  assert.equal(r.questions.length, 1);
});
