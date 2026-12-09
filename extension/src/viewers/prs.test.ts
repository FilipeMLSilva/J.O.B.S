// Stage H2 M1: the PRs Viewer's model, source, actions and page, with fakes. The sandbox scenario h10 runs the same code
// through the real CLI and the gh stand-in.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GhApiPort, GhResponse } from '../inbox/ghApi.js';
import { refusalFor } from '../live/allowList.js';
import type { ReviewResult } from '../review/engine.js';
import { createApprovalPort } from '../autonomy/approvals.js';
import { createViewerApprovals, fromApprovalPort, fromConfirm, type ViewerApprovals } from './approvals.js';
import { fixtureListing, FIXTURE_NOW } from './fixtures.js';
import { MilestoneTrack } from './milestones.js';
import { PrActions, ticketKeyOfPr } from './prActions.js';
import { applyFilter, changedSince, changesRequestedBy, ciOf, mergeOf, reviewOf } from './prModel.js';
import { PrSource, repoTargets, targetOf } from './prSource.js';
import type { ReviewDrafter } from './reviewDrafter.js';
import { MemorySeenStore } from './seenStore.js';
import { engineReviewDrafter } from './reviewDrafter.js';

// ---- the model ---------------------------------------------------------------------------------------------------

test('CI: failing beats pending beats passing; no checks is none', () => {
  assert.equal(ciOf([]).state, 'none');
  assert.equal(ciOf([{ name: 'a', conclusion: 'success' }, { name: 'b', conclusion: null }]).state, 'pending');
  const failing = ciOf([{ name: 'a', conclusion: 'success' }, { name: 'b', conclusion: 'failure' }, { name: 'c', conclusion: null }]);
  assert.equal(failing.state, 'failing');
  assert.deepEqual(failing.failing, ['b']);
  assert.equal(ciOf([{ name: 'a', conclusion: 'skipped' }, { name: 'b', conclusion: 'neutral' }]).state, 'passing');
});

test('review state: a later decisive review replaces an earlier one; a comment decides nothing', () => {
  assert.equal(reviewOf([{ user: 'bob', state: 'CHANGES_REQUESTED' }, { user: 'bob', state: 'APPROVED' }], []), 'approved');
  assert.equal(reviewOf([{ user: 'bob', state: 'APPROVED' }, { user: 'carol', state: 'CHANGES_REQUESTED' }], []), 'changes_requested');
  assert.equal(reviewOf([{ user: 'bob', state: 'COMMENTED' }], ['carol']), 'pending');
  assert.equal(reviewOf([], []), 'none');
});

test('mergeability: conflicts, blocked, behind, clean, unknown', () => {
  assert.equal(mergeOf(false, 'dirty'), 'conflicts');
  assert.equal(mergeOf(true, 'blocked'), 'blocked');
  assert.equal(mergeOf(true, 'behind'), 'behind');
  assert.equal(mergeOf(true, 'clean'), 'clean');
  assert.equal(mergeOf(null, undefined), 'unknown');
});

test('changed since you last looked: new to you, new commits, new review, CI change, new comments', () => {
  const row = { headSha: 'b', ci: 'passing' as const };
  const facts = { reviews: [{ user: 'x', state: 'approved' }], commentCount: 3 };
  assert.deepEqual(changedSince(row, facts, undefined), ['new to you']);
  assert.deepEqual(changedSince(row, facts, { headSha: 'b', ci: 'passing', reviews: 1, comments: 3, at: 0 }), []);
  assert.deepEqual(changedSince(row, facts, { headSha: 'a', ci: 'pending', reviews: 0, comments: 1, at: 0 }), ['new commits', 'new review', 'CI pending to passing', 'new comments']);
});

test('filters: mine, review requested, needs attention; an errored repo stays visible', () => {
  const groups = fixtureListing().groups;
  const numbers = (f: Parameters<typeof applyFilter>[1]) => applyFilter(groups, f).flatMap((g) => g.rows.map((r) => r.number));
  assert.deepEqual(numbers('mine'), [12]);
  assert.deepEqual(numbers('review-requested'), [13]);
  assert.deepEqual(numbers('needs-attention').sort((a, b) => a - b), [3, 12, 13, 14], 'PR 12 is mine and changed since I looked');
  assert.equal(applyFilter(groups, 'mine').some((g) => g.error), true, 'the repo that could not be read is still shown');
  assert.equal(numbers('all').length, 4);
});

// ---- repos -------------------------------------------------------------------------------------------------------

test('repo targets: deduplicated, host kept, bad names dropped', () => {
  const t = repoTargets(['ghe.example.test/acme/widget-api', 'ghe.example.test/acme/widget-api', 'acme/widget-web', 'nonsense', undefined], 'ghe.example.test');
  assert.deepEqual(t.map((x) => x.repoArg), ['ghe.example.test/acme/widget-api', 'ghe.example.test/acme/widget-web']);
  assert.equal(targetOf('acme/x')?.repoArg, 'acme/x');
});

test('the gh allow-list admits the list, files and commits reads, and still refuses a merge', () => {
  const ok = (path: string) => refusalFor('gh', ['api', '--include', '--hostname', 'ghe.example.test', path]);
  assert.equal(ok('repos/acme/widget-api/pulls?state=open&per_page=100'), undefined);
  assert.equal(ok('repos/acme/widget-api/pulls/12/commits'), undefined);
  assert.equal(ok('repos/acme/widget-api/pulls/12/files'), undefined);
  assert.match(ok('repos/acme/widget-api/pulls/12/merge') ?? '', /not on the live-path allow-list/);
  assert.match(refusalFor('gh', ['pr', 'merge', '12']) ?? '', /merg/);
});

// ---- the source --------------------------------------------------------------------------------------------------

class FakeApi implements GhApiPort {
  readonly calls: string[] = [];
  constructor(private readonly routes: Record<string, unknown>) {}
  async get(path: string): Promise<GhResponse> {
    this.calls.push(path);
    if (!(path in this.routes)) throw new Error(`HTTP 404: ${path}`);
    return { status: 200, headers: {}, body: this.routes[path] };
  }
}

const SLUG = 'acme/widget-api';
const routes = (): Record<string, unknown> => ({
  user: { login: 'alice-dev' },
  [`repos/${SLUG}/pulls?state=open&per_page=100`]: [{ number: 7, title: '[ABC-1] x', user: { login: 'alice-dev' }, html_url: 'u', created_at: '2026-10-07T00:00:00Z', head: { sha: 'aaa1111', ref: 'feature/ABC-1-x' }, draft: false }],
  [`repos/${SLUG}/pulls/7`]: { mergeable: true, mergeable_state: 'clean', requested_reviewers: [{ login: 'bob-dev' }], head: { sha: 'aaa1111', ref: 'feature/ABC-1-x' }, base: { ref: 'main' }, user: { login: 'alice-dev' }, title: '[ABC-1] x', state: 'open' },
  [`repos/${SLUG}/pulls/7/reviews?per_page=100`]: [],
  [`repos/${SLUG}/commits/aaa1111/check-runs?per_page=100`]: { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] },
  [`repos/${SLUG}/issues/7/comments?per_page=100`]: [],
  [`repos/${SLUG}/pulls/7/comments?per_page=100`]: [],
});

test('the source reads each repo once and reuses the Inbox feed for a PR it already tracks', async () => {
  const api = new FakeApi(routes());
  const source = new PrSource({ apiFor: () => api, now: () => FIXTURE_NOW });
  const targets = repoTargets([`ghe.example.test/${SLUG}`]);
  const fresh = await source.list(targets);
  assert.equal(fresh.listing.groups[0]!.rows[0]!.ci, 'passing');
  assert.ok(api.calls.some((c) => c.includes('check-runs')));

  const api2 = new FakeApi(routes());
  const viaFeed = new PrSource({ apiFor: () => api2, now: () => FIXTURE_NOW });
  const snap = { key: `ghe.example.test/${SLUG}#7`, repo: `ghe.example.test/${SLUG}`, number: 7, title: 't', url: 'u', author: 'alice-dev', state: 'open' as const, headSha: 'aaa1111', mine: true, reviewRequested: false, assigned: false, mentionAt: null, comments: [], reviews: [], checks: [{ name: 'feed-build', conclusion: 'failure' }] };
  const reused = await viaFeed.list(targets, { feed: [snap] });
  assert.equal(reused.listing.groups[0]!.rows[0]!.ci, 'failing', 'the feed snapshot was used');
  assert.equal(api2.calls.some((c) => c.includes('check-runs') || c.includes('/reviews') || c.includes('/comments')), false, 'nothing the feed already had was fetched again');
});

test('a repo that cannot be read is a group with an error, not a silent gap', async () => {
  const source = new PrSource({ apiFor: () => new FakeApi({ user: { login: 'alice-dev' } }) });
  const { listing } = await source.list(repoTargets(['ghe.example.test/acme/gone']));
  assert.match(listing.groups[0]!.error ?? '', /404/);
});

// ---- the approval port -------------------------------------------------------------------------------------------

test('approvals: only a yes makes an Approved; the ticket-match allow-all is opt-in and applies to nothing else', async () => {
  const asked: string[] = [];
  const yes = fromConfirm({ confirm: async (t) => (asked.push(t), true) });
  const no = fromConfirm({ confirm: async () => false });
  const req = { kind: 'review-post' as const, title: 'Post', detail: 'd', approveLabel: 'Post' };
  assert.ok(await yes.request(req));
  assert.equal(await no.request(req), undefined);

  const auto = fromConfirm({ confirm: async () => false, autoConfirmTicket: () => true });
  assert.ok(await auto.request({ ...req, kind: 'ticket-match' }), 'ticket match runs on the opt-in');
  assert.equal(await auto.request(req), undefined, 'a review post still asks');
  assert.equal(auto.automatic?.('ticket-match'), true);
  assert.equal(auto.automatic?.('review-post'), false);

  // H1's port: asked normally, answered for the person in autonomous mode, and the viewer sees `automatic`.
  const questions: string[] = [];
  let autonomous = false;
  const port = createApprovalPort({ ask: async (t) => (questions.push(t), true), autonomous: () => autonomous, allowPushAndPr: () => false });
  const viaPort = fromApprovalPort(port);
  assert.equal((await viaPort.request(req))?.automatic, false);
  assert.equal(questions.length, 1);
  autonomous = true;
  assert.equal((await viaPort.request({ ...req, kind: 'jira-assign-start' }))?.automatic, true);
  assert.equal(questions.length, 1, 'autonomous mode asked nobody');
  assert.equal(viaPort.automatic?.('review-post'), true);
  assert.equal(createViewerApprovals({ confirm: async () => true }).automatic?.('jira-assign-start'), false);
});

// ---- the actions -------------------------------------------------------------------------------------------------

interface Harness {
  actions: PrActions;
  posted: { decisionId: string }[];
  asked: string[];
  traces: string[];
  breakage: string[];
}

function harness(opts: { approve?: boolean; draft?: ReviewResult; postFails?: boolean; automatic?: boolean } = {}): Harness {
  const api = new FakeApi(routes());
  const posted: Harness['posted'] = [];
  const asked: string[] = [];
  const traces: string[] = [];
  const breakage: string[] = [];
  const drafter: ReviewDrafter = {
    draft: async (_t, hooks) => (hooks?.onDiff?.(), opts.draft ?? { kind: 'awaiting_approval', decisionId: 'd-review', body: 'Review body' }),
    stage: async (i) => ({ kind: 'staged', decisionId: `d-recheck-${i.number}` }),
    // The real drafter records the approval in the decision ledger and posts through ReviewEngine.postApproved.
    post: async (decisionId) => {
      if (opts.postFails) return { posted: false, message: 'gh pr review failed: boom' };
      posted.push({ decisionId });
      return { posted: true };
    },
  };
  const base = fromConfirm({ confirm: async (t) => (asked.push(t), opts.approve ?? true) });
  const approvals: ViewerApprovals = { request: (r) => base.request(r), automatic: () => opts.automatic === true };
  const actions = new PrActions({
    source: new PrSource({ apiFor: () => api, now: () => FIXTURE_NOW }),
    targets: () => repoTargets([`ghe.example.test/${SLUG}`]),
    drafter,
    approvals,
    seen: new MemorySeenStore(),
    trace: (l) => traces.push(l),
    breakage: async (action, stage) => (breakage.push(`${action}/${stage}`), 'report.md'),
    now: () => FIXTURE_NOW,
  });
  return { actions, posted, asked, traces, breakage };
}

const REPO = `ghe.example.test/${SLUG}`;

test('ticket key from a PR: title tag, plain key, branch; TASK-0000 and keyless are not tickets', () => {
  assert.equal(ticketKeyOfPr('[abc-12] x', 'main'), 'ABC-12');
  assert.equal(ticketKeyOfPr('x', 'feature/ABC-9-y'), 'ABC-9');
  assert.equal(ticketKeyOfPr('[TASK-0000] x', 'jobs/task-0000-x'), undefined);
  assert.equal(ticketKeyOfPr('Refactor', 'carol/logger'), undefined);
});

test('Status is read-only and live, with milestones', async () => {
  const h = harness();
  const s = await h.actions.status(REPO, 7);
  assert.equal(s.ci, 'passing');
  assert.deepEqual(s.blockers, ['waiting for review from bob-dev']);
  assert.deepEqual(h.actions.milestonesOf(REPO, 7, 'status')?.map((m) => m.state), ['done', 'done']);
  assert.equal(h.posted.length, 0);
});

test('Review: a draft is held, nothing is posted, and the approval posts exactly that body as a comment', async () => {
  const h = harness();
  const drafted = await h.actions.draftReview(REPO, 7);
  assert.equal(drafted.status, 'draft_ready');
  assert.equal(h.posted.length, 0, 'drafting posts nothing');
  assert.equal(h.asked.length, 0, 'drafting asks nothing');
  assert.equal(h.actions.milestonesOf(REPO, 7, 'review')?.find((m) => m.id === 'awaiting_approval')?.state, 'running');
  const result = await h.actions.approveAndPost(REPO, 7, 'approve');
  assert.equal(result.status, 'posted');
  assert.equal(h.posted.length, 1);
  assert.equal(h.posted[0]!.decisionId, 'd-review', 'the post is the drafted decision, through the review engine');
  assert.match(h.traces.join('\n'), /review-post .*#7: posted/);
  assert.equal(h.actions.pendingPost(REPO, 7), undefined);
  assert.deepEqual(h.actions.milestonesOf(REPO, 7, 'review')?.map((m) => m.state), ['done', 'done', 'done', 'done', 'done']);
});

test('Review declined: the draft stays held and nothing is posted', async () => {
  const h = harness({ approve: false });
  await h.actions.draftReview(REPO, 7);
  const result = await h.actions.approveAndPost(REPO, 7, 'approve');
  assert.equal(result.status, 'declined');
  assert.equal(h.posted.length, 0);
  assert.ok(h.actions.pendingPost(REPO, 7), 'still held for a later approval');
  assert.match(h.traces.join('\n'), /declined, nothing posted/);
});

test('dispatchReview resolves draftReady without asking; 2026-10-22: with no verdict from J.O.B.S even an automatic port posts nothing (the person picks one)', async () => {
  const normal = harness();
  assert.equal((await normal.actions.dispatchReview(REPO, 7)).status, 'draft_ready');
  assert.equal(normal.asked.length, 0);
  assert.equal(normal.posted.length, 0);
  const auto = harness({ automatic: true });
  const out = await auto.actions.dispatchReview(REPO, 7);
  assert.equal(out.status, 'draft_ready');
  assert.match(out.message ?? '', /Post it with that verdict or override it/);
  assert.equal(auto.posted.length, 0);
  // With J.O.B.S's verdict the message says it, and still nothing is posted outside autonomous mode.
  const proposed = harness({ draft: { kind: 'awaiting_approval', decisionId: 'd-review', body: 'Review body', counts: { met: 2, unmet: 1, unclear: 0 } } });
  assert.match((await proposed.actions.dispatchReview(REPO, 7)).message ?? '', /J\.O\.B\.S proposes Request changes \(1 of 3 criteria not met\)/);
  assert.equal(proposed.posted.length, 0);
});

test('(updated on purpose): a PR with no ticket key is reviewed against criteria implied by the PR itself, never against nothing', async () => {
  const r = routes();
  (r[`repos/${SLUG}/pulls/7`] as { title: string; head: { ref: string } }).title = 'Refactor';
  (r[`repos/${SLUG}/pulls/7`] as { head: { ref: string } }).head.ref = 'carol/logger';
  const api = new FakeApi(r);
  const seen: { key: string; ticket?: { title: string; description: string } }[] = [];
  const actions = new PrActions({ source: new PrSource({ apiFor: () => api }), targets: () => [], drafter: { draft: async (t) => (seen.push(t), { kind: 'awaiting_approval', decisionId: 'd', body: 'x' }), stage: async () => ({ kind: 'error', message: 'n/a' }), post: async () => ({ posted: true }) }, approvals: fromConfirm({ confirm: async () => true }), seen: new MemorySeenStore(), trace: () => undefined });
  const out = await actions.draftReview(REPO, 7);
  assert.equal(out.status, 'draft_ready');
  assert.equal(seen[0]!.key, ['PR', 7].join('-'), 'the pull request stands for its own ticket');
  assert.equal(seen[0]!.ticket!.title, 'Refactor');
  assert.match(seen[0]!.ticket!.description, /names no Jira ticket[\s\S]*Acceptance criteria:\n- The change does what/);
});

test('a failed post is traced, reported as a breakage, and leaves the draft held', async () => {
  const h = harness({ postFails: true });
  await h.actions.draftReview(REPO, 7);
  const result = await h.actions.approveAndPost(REPO, 7, 'approve');
  assert.equal(result.status, 'error');
  assert.deepEqual(h.breakage, ['review-post/post']);
  assert.match((result as { message: string }).message, /breakage report/);
  assert.ok(h.actions.pendingPost(REPO, 7));
});

test('milestones: failing a step skips the rest', () => {
  const t = new MilestoneTrack('review');
  t.done('fetched');
  t.failed('diff_read', 'no diff');
  assert.deepEqual(t.milestones.map((m) => m.state), ['done', 'failed', 'skipped', 'skipped', 'skipped']);
});

// ---- the page ----------------------------------------------------------------------------------------------------

// ---- the one road to GitHub --------------------------------------------------------------------------------------

test('the drafter records the approval in the decision ledger, then posts only through ReviewEngine.postApproved', async () => {
  const calls: string[] = [];
  const sidecar = {
    async request<T>(method: string, params: unknown): Promise<T> {
      calls.push(method);
      if (method === 'review/stage') return { status: 'awaiting_approval', decisionId: 'd1' } as T;
      if (method === 'decision/answer') {
        assert.deepEqual(params, { id: 'd1', answer: { kind: 'chosen', option: 1 } }, 'option 1 is "post this draft as a comment review"');
        return {} as T;
      }
      if (method === 'review/authorized') return { authorized: [{ decisionId: 'd1', repo: 'o/r', number: 4, body: 'text', runId: 'review-x' }], waiting: 0 } as T;
      if (method === 'review/claim') return { status: 'claimed' } as T;
      if (method === 'review/posted') return {} as T;
      throw new Error(`unexpected ${method}`);
    },
  };
  const posts: string[] = [];
  const drafter = engineReviewDrafter({ sidecar, storagePath: 's', tickets: { getTicket: async () => ({ id: 'A-1', key: 'A-1', title: 't', description: '', repo: undefined, labels: [] } as never) }, diffs: { diff: async () => '' }, poster: { post: async (r) => void posts.push(`${r.repo}#${r.number}:${r.body}`) } });
  const staged = await drafter.stage({ key: 'A-1', repo: 'o/r', number: 4, body: 'text', notAddressed: 1, partly: 0 });
  assert.deepEqual(staged, { kind: 'staged', decisionId: 'd1' });
  assert.deepEqual(posts, [], 'staging posts nothing');
  assert.deepEqual(await drafter.post('d1'), { posted: true });
  assert.deepEqual(posts, ['o/r#4:text']);
  assert.deepEqual(calls, ['review/stage', 'decision/answer', 'review/authorized', 'review/claim', 'review/posted']);
});

test('F3 approvals: a dismissed approval is no approval, and the latest review of each reviewer decides (an approval after a dismissal counts)', () => {
  assert.equal(reviewOf([{ user: 'bob', state: 'APPROVED' }, { user: 'bob', state: 'DISMISSED' }], []), 'none');
  assert.equal(reviewOf([{ user: 'bob', state: 'DISMISSED' }, { user: 'bob', state: 'APPROVED' }], []), 'approved');
  assert.equal(reviewOf([{ user: 'bob', state: 'APPROVED' }, { user: 'carol', state: 'APPROVED' }, { user: 'carol', state: 'CHANGES_REQUESTED' }], []), 'changes_requested');
});

test('The post offers both verdicts, the leading one first (the person\'s click, else J.O.B.S\'s), and the verdict reaches the poster', async () => {
  const seen: { title: string; detail: string; choices: string[]; guard?: string }[] = [];
  const h = harness({ draft: { kind: 'awaiting_approval', decisionId: 'd-review', body: 'Review body', counts: { met: 3, unmet: 0, unclear: 0 } } });
  const actions = h.actions as unknown as { deps: { approvals: ViewerApprovals } };
  const inner = actions.deps.approvals;
  actions.deps.approvals = { ...inner, request: (r) => (seen.push({ title: r.title, detail: r.detail, choices: (r.choices ?? []).map((c) => c.value), ...(r.guard ? { guard: r.guard } : {}) }), inner.request(r)) };
  await h.actions.draftReview(REPO, 7);
  const out = await h.actions.approveAndPost(REPO, 7, 'request-changes', { by: 'person' });
  assert.equal(out.status, 'posted');
  assert.equal(out.status === 'posted' && out.verdict, 'request-changes');
  assert.match(seen[0]!.title, /: Request changes$/);
  assert.deepEqual(seen[0]!.choices, ['request-changes', 'approve'], 'the person\'s click leads; the other verdict overrides it');
  assert.match(seen[0]!.detail, /J\.O\.B\.S proposes: Approve \(all 3 criteria are met\)\.\nYou chose: Request changes, overriding J\.O\.B\.S\./);
  assert.equal(seen[0]!.guard, undefined, 'a verdict leads, so autonomous mode may answer it');
  assert.match(h.traces.join('\n'), /posted \(Request changes\) \(the person overrode J\.O\.B\.S's Approve\)/);
});

test('In the approval the person overrides J.O.B.S\'s verdict; with no verdict at all the person must pick (a guard)', async () => {
  const h = harness({ draft: { kind: 'awaiting_approval', decisionId: 'd-review', body: 'Review body', counts: { met: 1, unmet: 1, unclear: 1 } } });
  const actions = h.actions as unknown as { deps: { approvals: ViewerApprovals } };
  const picked: string[][] = [];
  actions.deps.approvals = fromConfirm({ confirm: async () => false, choose: async (_t, _d, labels) => (picked.push([...labels]), 1) });
  await h.actions.draftReview(REPO, 7);
  const out = await h.actions.approveAndPost(REPO, 7);
  assert.deepEqual(picked[0], ['Request changes and post', 'Approve and post'], 'J.O.B.S proposes Request changes: it comes first');
  assert.equal(out.status === 'posted' && out.verdict, 'approve', 'the person picked the other: Approve is posted');
  const none = harness();
  const seen: (string | undefined)[] = [];
  const n = none.actions as unknown as { deps: { approvals: ViewerApprovals } };
  const inner = n.deps.approvals;
  n.deps.approvals = { ...inner, request: (r) => (seen.push(r.guard), inner.request(r)) };
  await none.actions.draftReview(REPO, 7);
  await none.actions.approveAndPost(REPO, 7);
  assert.ok(seen[0], 'no verdict from anyone: autonomy never guesses one');
});

test('In autonomous mode J.O.B.S posts its own verdict right after the draft (the AI decides), and the approval port records it', async () => {
  for (const [counts, want] of [[{ met: 4, unmet: 0, unclear: 0 }, 'Approve'], [{ met: 2, unmet: 1, unclear: 1 }, 'Request changes']] as const) {
    const h = harness({ draft: { kind: 'awaiting_approval', decisionId: 'd-review', body: 'Review body', counts } });
    const port = createApprovalPort({ ask: async () => { throw new Error('nobody is asked in autonomous mode'); }, autonomous: () => true, allowPushAndPr: () => false });
    (h.actions as unknown as { deps: { approvals: ViewerApprovals } }).deps.approvals = fromApprovalPort(port);
    const out = await h.actions.dispatchReview(REPO, 7);
    assert.equal(out.status, 'posted', JSON.stringify(out));
    assert.match(out.message ?? '', new RegExp(`Posted by J\\.O\\.B\\.S \\(autonomous\\): ${want}`));
    assert.equal(h.posted.length, 1);
    assert.match(h.traces.join('\n'), new RegExp(`posted \\(${want}\\) \\(autonomous: J\\.O\\.B\\.S decided\\)`));
    assert.equal(port.decisions().length, 1, 'recorded as an autonomous decision');
  }
});

test('The Verdict card\'s text is used as edited (staged again, a new decision); cleared, the approval goes up with no comment and is the only choice; Discard drops the draft', async () => {
  const h = harness({ draft: { kind: 'awaiting_approval', decisionId: 'd-review', body: 'Review body', counts: { met: 3, unmet: 0, unclear: 0 } } });
  await h.actions.draftReview(REPO, 7);
  assert.deepEqual([...h.actions.draftDecisionIds()], ['d-review']);
  assert.deepEqual(await h.actions.useText(REPO, 7, 'Review body'), { status: 'ok' });
  assert.equal(h.actions.pendingPost(REPO, 7)!.decisionId, 'd-review', 'unchanged text: the same decision');
  assert.deepEqual(await h.actions.useText(REPO, 7, '  '), { status: 'ok' });
  assert.equal(h.actions.pendingPost(REPO, 7)!.decisionId, 'd-review', 'a cleared text is not staged (the approval goes up bare)');
  assert.deepEqual(await h.actions.useText(REPO, 7, 'Review body, edited'), { status: 'ok' });
  const p = h.actions.pendingPost(REPO, 7)!;
  assert.deepEqual([p.body, p.decisionId, p.proposed?.verdict], ['Review body, edited', 'd-recheck-7', 'approve'], 'staged again; J.O.B.S\'s proposal stays');
  const seen: { detail: string; choices: string[] }[] = [];
  const actions = h.actions as unknown as { deps: { approvals: ViewerApprovals } };
  const inner = actions.deps.approvals;
  actions.deps.approvals = { ...inner, request: (r) => (seen.push({ detail: r.detail, choices: (r.choices ?? []).map((c) => c.value) }), inner.request(r)) };
  const out = await h.actions.approveAndPost(REPO, 7, 'approve', { by: 'person', bare: true });
  assert.equal(out.status, 'posted');
  assert.deepEqual(h.posted.map((x) => x.decisionId), ['d-recheck-7']);
  assert.match(seen[0]!.detail, /The text was cleared: the approval is posted with no comment/);
  assert.deepEqual(seen[0]!.choices, ['approve'], 'no comment: Request changes is not offered');
  assert.equal((await h.actions.useText(REPO, 7, 'x')).status, 'error', 'posted: no draft left');
  // Discard: the draft and its milestones are gone, its decision answered "Discard the draft".
  const d = harness({ draft: { kind: 'awaiting_approval', decisionId: 'd-two', body: 'B' } });
  const discarded: string[] = [];
  (d.actions as unknown as { deps: { drafter: { discard?: (id: string) => Promise<void> } } }).deps.drafter.discard = async (id) => void discarded.push(id);
  await d.actions.draftReview(REPO, 7);
  assert.ok(d.actions.milestonesOf(REPO, 7, 'review')?.length);
  assert.equal(await d.actions.discardDraft(REPO, 7), true);
  assert.equal(d.actions.pendingPost(REPO, 7), undefined);
  assert.equal(d.actions.milestonesOf(REPO, 7, 'review'), undefined, 'as it was before Draft a review');
  assert.deepEqual(discarded, ['d-two']);
  assert.deepEqual(d.posted, []);
  assert.equal(await d.actions.discardDraft(REPO, 7), false);
});

test('A draft the sidecar still holds is held again after a reload, with J.O.B.S\'s proposal and its milestones at the approval', () => {
  const h = harness();
  assert.equal(h.actions.restoreDraft({ repo: REPO, number: 7, key: 'ABC-1', body: 'Kept', decisionId: 'd-kept', draftedAt: 5, counts: { met: 2, unmet: 0, unclear: 0 } }), true);
  const p = h.actions.pendingPost(REPO, 7)!;
  assert.deepEqual([p.body, p.decisionId, p.proposed?.verdict], ['Kept', 'd-kept', 'approve']);
  assert.deepEqual(h.actions.milestonesOf(REPO, 7, 'review')!.map((m) => m.state).slice(0, 4), ['done', 'done', 'done', 'running']);
  assert.equal(h.actions.restoreDraft({ repo: REPO, number: 7, key: 'ABC-1', body: 'Other', decisionId: 'd-other', draftedAt: 6 }), false, 'a draft held already stays');
});

test('Who has a change request standing: each reviewer\'s latest decisive review (a later approval or a dismissal lifts it)', () => {
  const reviews = [
    { user: 'wiz-app[bot]', state: 'CHANGES_REQUESTED' },
    { user: 'carol', state: 'CHANGES_REQUESTED' },
    { user: 'carol', state: 'APPROVED' },
    { user: 'dave', state: 'COMMENTED' },
  ];
  assert.deepEqual(changesRequestedBy(reviews), ['wiz-app[bot]']);
  assert.deepEqual(changesRequestedBy([...reviews, { user: 'wiz-app[bot]', state: 'DISMISSED' }]), []);
});
