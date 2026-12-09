// C2: "0 posts without approval across the test suite". The sidecar's own
// approval check is covered in Rust (review_rpc.rs); here the extension side
// proves it posts only what `review/authorized` returns, and that the gh
// command shape can never approve or merge.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { GuardedRunner, refusalFor } from '../live/allowList.js';
import { FakeTicketSource, RecordingRunner } from '../live/fakePorts.js';
import { ScriptedSidecar } from '../inbox/fakePorts.js';
import { hasProvenanceMarker } from '../provenance/index.js';
import { ReviewEngine, type ReviewUi } from './engine.js';
import { GhPrDiff, GhReviewPoster } from './ghReview.js';
import type { ApprovedReview, PrDiffPort, ReviewPoster } from './ports.js';

class RecordingPoster implements ReviewPoster {
  readonly posts: ApprovedReview[] = [];
  constructor(private readonly fail = false) {}
  async post(review: ApprovedReview): Promise<void> {
    if (this.fail) throw new Error('gh: boom');
    this.posts.push(review);
  }
}

const ui: ReviewUi & { log: string[] } = {
  log: [],
  info(m) {
    this.log.push(m);
  },
  warn(m) {
    this.log.push(m);
  },
  error(m) {
    this.log.push(m);
  },
  approvalWaiting() {
    this.log.push('approval waiting');
  },
};
const diffs: PrDiffPort = { diff: async () => '+fn limit() {}' };
const ticket = { id: 'ABC-1', title: 'Limiter', description: '## Acceptance Criteria\n- a', repo: 'o/r', labels: [] };

function build(answers: Record<string, unknown>, poster = new RecordingPoster()) {
  const sidecar = new ScriptedSidecar(answers);
  const engine = new ReviewEngine({ sidecar, degraded: () => undefined, ui, storagePath: '/tmp/x', tickets: new FakeTicketSource(ticket), diffs, poster });
  return { engine, sidecar, poster };
}

const item = { decisionId: 'd1', repo: 'o/r', number: 4, body: 'the review', runId: 'review-abc', key: 'ABC-1' };

test('drafting a review never posts, whatever the sidecar answers', async () => {
  for (const status of ['awaiting_approval', 'no_criteria', 'blocked', 'model_unavailable', 'unreadable', 'refused', 'already_posted']) {
    const { engine, poster } = build({ 'review/draft': { status, decisionId: 'd1', message: 'm' } });
    await engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
    assert.equal(poster.posts.length, 0, status);
  }
});

test('The review research rides on review/draft as `research`, outside the ticket text and the diff; none means the old request', async () => {
  const answers = { 'review/draft': { status: 'awaiting_approval', decisionId: 'd1', body: 'b' } };
  const sidecar = new ScriptedSidecar(answers);
  const asked: string[] = [];
  const engine = new ReviewEngine({ sidecar, degraded: () => undefined, ui, storagePath: '/tmp/x', tickets: new FakeTicketSource(ticket), diffs, poster: new RecordingPoster(), research: async (t) => { asked.push(t.key); return 'RESEARCH-FENCED'; } });
  await engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  const sent = sidecar.calls.find((c) => c.method === 'review/draft')!.params as Record<string, unknown>;
  assert.equal(sent.research, 'RESEARCH-FENCED');
  assert.ok(!String(sent.ticketDescription).includes('RESEARCH') && !String(sent.diff).includes('RESEARCH'));
  assert.deepEqual(asked, ['ABC-1']);
  const plain = build(answers);
  await plain.engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  assert.ok(!('research' in (plain.sidecar.calls.find((c) => c.method === 'review/draft')!.params as object)));
  const empty = new ScriptedSidecar(answers);
  await new ReviewEngine({ sidecar: empty, degraded: () => undefined, ui, storagePath: '/tmp/x', tickets: new FakeTicketSource(ticket), diffs, poster: new RecordingPoster(), research: async () => { throw new Error('x'); } }).review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  assert.ok(!('research' in (empty.calls.find((c) => c.method === 'review/draft')!.params as object)), 'a failing research is the old request');
});

test('nothing authorised means nothing posted', async () => {
  const { engine, poster, sidecar } = build({ 'review/authorized': { authorized: [], waiting: 2 } });
  assert.deepEqual(await engine.postApproved(), []);
  assert.equal(poster.posts.length, 0);
  assert.deepEqual(sidecar.methods(), ['review/authorized']);
});

test('an authorised review is claimed, posted once with its stored body, then recorded as posted', async () => {
  const { engine, poster, sidecar } = build({ 'review/authorized': { authorized: [item], waiting: 0 }, 'review/claim': { status: 'claimed' }, 'review/posted': { status: 'recorded' } });
  const out = await engine.postApproved();
  assert.deepEqual(out, [{ decisionId: 'd1', posted: true }]);
  assert.equal(poster.posts.length, 1);
  assert.equal(poster.posts[0].body, 'the review');
  assert.deepEqual(sidecar.methods(), ['review/authorized', 'review/claim', 'review/posted']);
});

test('a failed post is not recorded as posted and its claim is released, so it can be retried', async () => {
  const { engine, sidecar } = build({ 'review/authorized': { authorized: [item], waiting: 0 }, 'review/claim': { status: 'claimed' }, 'review/release': { status: 'released' }, 'review/posted': {} }, new RecordingPoster(true));
  const out = await engine.postApproved();
  assert.equal(out[0].posted, false);
  assert.ok(!sidecar.methods().includes('review/posted'));
  assert.deepEqual(sidecar.methods(), ['review/authorized', 'review/claim', 'review/release']);
});

test('A draft another poster holds (or already posted) is not posted; a claim that cannot be taken posts nothing', async () => {
  for (const status of ['posting', 'posted', 'unknown']) {
    const { engine, poster } = build({ 'review/authorized': { authorized: [item], waiting: 0 }, 'review/claim': { status }, 'review/posted': {} });
    assert.deepEqual(await engine.postApproved(), [], status);
    assert.equal(poster.posts.length, 0, status);
  }
  const { engine, poster } = build({ 'review/authorized': { authorized: [item], waiting: 0 }, 'review/claim': new Error('busy') });
  const out = await engine.postApproved();
  assert.equal(out[0]!.posted, false);
  assert.match(out[0]!.error ?? '', /could not claim/);
  assert.equal(poster.posts.length, 0, 'no claim, no post (an older sidecar posts nothing rather than twice)');
});

test('a placeholder or malformed key is refused before the tracker or the diff is touched', async () => {
  const { engine, sidecar } = build({});
  const r = await engine.review({ repo: 'o/r', number: 4, key: 'TASK-0000' });
  assert.equal(r.kind, 'refused');
  assert.equal(sidecar.calls.length, 0);
});

test('the poster adds the provenance marker and only ever runs `gh pr review --comment`', async () => {
  const runner = new RecordingRunner(() => ({ code: 0, stdout: '', stderr: '' }));
  await new GhReviewPoster(new GuardedRunner(runner), undefined).post(item as unknown as ApprovedReview);
  assert.equal(runner.calls.length, 1);
  const args = runner.calls[0].args;
  assert.deepEqual(args.slice(0, 6), ['pr', 'review', '4', '--repo', 'o/r', '--comment']);
  assert.ok(!args.includes('--approve'));
  assert.ok(hasProvenanceMarker(args[args.length - 1]));
  const diffRunner = new RecordingRunner(() => ({ code: 0, stdout: 'D', stderr: '' }));
  assert.equal(await new GhPrDiff(diffRunner, undefined).diff('o/r', 4), 'D');
});

test('caveat 1: the allow-list takes a review with its verdict (comment, approve, request changes); merge and any other shape stay refused', () => {
  const ok = ['pr', 'review', '4', '--repo', 'o/r', '--comment', '--body', 'text'];
  assert.equal(refusalFor('gh', ok), undefined);
  assert.equal(refusalFor('gh', ['pr', 'review', '4', '--repo', 'o/r', '--approve', '--body', 'x']), undefined);
  assert.equal(refusalFor('gh', ['pr', 'review', '4', '--repo', 'o/r', '--request-changes', '--body', 'x']), undefined);
  assert.match(refusalFor('gh', [...ok, '--approve']) ?? '', /allowed only as/, 'two verdicts at once is another shape');
  assert.match(refusalFor('gh', ['pr', 'review', '4', '--approve']) ?? '', /allowed only as/, 'no body, no repo: refused');
  assert.match(refusalFor('gh', ['pr', 'review', '4', '--repo', 'o/r', '--dismiss', '--body', 'x']) ?? '', /allowed only as/);
  assert.match(refusalFor('gh', ['pr', 'merge', '4']) ?? '', /merg|allow-list/);
});

/** The only call sites of a review post: gh `pr review` only in ghReview.ts, `poster.post(` in review/engine.ts. */
test('static guard: a review can only be posted through ReviewEngine.postApproved', () => {
  const src = join(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== 'node_modules') walk(p);
      } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) files.push(p);
    }
  };
  walk(src);
  const rel = (f: string) => relative(src, f).split(sep).join('/');
  const reviewers = files.filter((f) => /['"]pr['"]\s*,\s*['"]review['"]/.test(readFileSync(f, 'utf8'))).map(rel);
  assert.deepEqual(reviewers.sort(), ['review/ghReview.ts']);
  const posters = files.filter((f) => /\.post\(/.test(readFileSync(f, 'utf8')) && /ReviewPoster|poster/.test(readFileSync(f, 'utf8'))).map(rel);
  assert.deepEqual(posters, ['review/engine.ts']);
  const engine = readFileSync(join(src, 'review/engine.ts'), 'utf8');
  assert.equal((engine.match(/poster\.post\(/g) ?? []).length, 1);
  assert.ok(engine.indexOf('poster.post(') > engine.indexOf("'review/authorized'"), 'the post follows the authorisation request');
  console.log('review posts without approval: 0 (structural: one post site, after review/authorized)');
});

test('D7/D5: the draft request carries the context cap and the budget limits', async () => {
  const sidecar = new ScriptedSidecar({ 'review/draft': { status: 'awaiting_approval', decisionId: 'd1' } });
  const engine = new ReviewEngine({
    sidecar,
    degraded: () => undefined,
    ui,
    storagePath: '/tmp/x',
    tickets: new FakeTicketSource(ticket),
    diffs,
    poster: new RecordingPoster(),
    budget: () => ({ maxModelRequestsPerRun: 7, maxModelRequestsPerDay: 70 }),
    maxContextChars: () => 9000,
  });
  await engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  const p = sidecar.calls[0].params as Record<string, unknown>;
  assert.equal(p.maxContextChars, 9000);
  assert.equal(p.maxModelRequestsPerRun, 7);
  assert.equal(p.maxModelRequestsPerDay, 70);
});

test('a budget-stopped draft is reported as nothing drafted, with no popup', async () => {
  const { engine } = build({ 'review/draft': { status: 'budget_stopped', message: 'stopped', budget: { reason: 'daily limit' } } });
  const r = await engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  assert.equal(r.kind, 'nothing_drafted');
});

import { isOwnPrVerdictRefusal } from './ghReview.js';

test('caveat 1 (2.2.3: the verdict rides on the approved draft): every post of the decision uses it; on your own PR it falls back to a comment that names the verdict', async () => {
  const runner = new RecordingRunner(() => ({ code: 0, stdout: '', stderr: '' }));
  const poster = new GhReviewPoster(new GuardedRunner(runner), undefined);
  const review = { ...item, verdict: 'request-changes' } as unknown as ApprovedReview;
  await poster.post(review);
  assert.equal(runner.calls[0]!.args[5], '--request-changes');
  await poster.post(review);
  assert.equal(runner.calls[1]!.args[5], '--request-changes', 'a retry (or another poster) reads the same verdict: never a silent comment');
  await new GhReviewPoster(new GuardedRunner(runner), undefined).post(review);
  assert.equal(runner.calls[2]!.args[5], '--request-changes', 'a second poster instance reads it too');
  await poster.post(item as unknown as ApprovedReview);
  assert.equal(runner.calls[3]!.args[5], '--comment', 'no verdict on the record is explicit: the review popup\'s own "post as a comment review"');
  let n = 0;
  const own = new RecordingRunner(() => (n++ === 0 ? { code: 1, stdout: '', stderr: 'GraphQL: Can not approve your own pull request (addPullRequestReview)' } : { code: 0, stdout: '', stderr: '' }));
  await new GhReviewPoster(new GuardedRunner(own), undefined).post({ ...item, verdict: 'approve' } as unknown as ApprovedReview);
  assert.deepEqual(own.calls.map((c) => c.args[5]), ['--approve', '--comment']);
  assert.match(own.calls[1]!.args[7]!, /^\*\*Verdict: Approve\*\* \(posted as a comment/);
  assert.ok(isOwnPrVerdictRefusal('Can not request changes on your own pull request'));
  assert.ok(!isOwnPrVerdictRefusal('HTTP 404: Not Found'));
});

test('Approve w/out Comment posts the approval with no review text (only the provenance line); Request changes always posts the text', async () => {
  const runner = new RecordingRunner(() => ({ code: 0, stdout: '', stderr: '' }));
  const poster = new GhReviewPoster(new GuardedRunner(runner), undefined);
  const review = item as unknown as ApprovedReview;
  await poster.post({ ...item, verdict: 'approve', bare: true } as unknown as ApprovedReview);
  assert.equal(runner.calls[0]!.args[5], '--approve');
  assert.ok(!runner.calls[0]!.args[7]!.includes(review.body), 'no review text');
  assert.match(runner.calls[0]!.args[7]!, /^---\n_Written by J\.O\.B\.S — run review-abc_$/, 'only the provenance line every J.O.B.S write carries');
  await poster.post({ ...item, verdict: 'request-changes', bare: true } as unknown as ApprovedReview);
  assert.equal(runner.calls[1]!.args[5], '--request-changes');
  assert.ok(runner.calls[1]!.args[7]!.startsWith(review.body.trimEnd().slice(0, 12)), 'a request for changes always says what');
  await poster.post({ ...item, verdict: 'approve' } as unknown as ApprovedReview);
  assert.ok(runner.calls[2]!.args[7]!.startsWith(review.body.trimEnd().slice(0, 12)), 'bare is per post: the next approval carries its text');
});

test('The integration evidence (the PR head\'s files, callers, checks, siblings) rides on review/draft; a failing integration falls back to the old request', async () => {
  const answers = { 'review/draft': { status: 'awaiting_approval', decisionId: 'd1', body: 'b' } };
  const sidecar = new ScriptedSidecar(answers);
  const asked: { repo: string; number: number; key: string; diff: string }[] = [];
  const engine = new ReviewEngine({
    sidecar,
    degraded: () => undefined,
    ui,
    storagePath: '/scratch/x',
    tickets: new FakeTicketSource(ticket),
    diffs,
    poster: new RecordingPoster(),
    integration: async (pr) => {
      asked.push(pr);
      return { checkoutRoots: ['o/r at aaaaaaa'], checkoutFiles: [{ path: 'src/a.rs', content: 'fn limit() {}' }], integration: [{ title: 'Checks: passed', text: 'ok' }], summary: 's' };
    },
  });
  await engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  assert.deepEqual(asked, [{ repo: 'o/r', number: 4, key: 'ABC-1', diff: '+fn limit() {}' }]);
  const sent = sidecar.calls.find((c) => c.method === 'review/draft')!.params as Record<string, unknown>;
  assert.deepEqual(sent.checkoutRoots, ['o/r at aaaaaaa']);
  assert.deepEqual(sent.integration, [{ title: 'Checks: passed', text: 'ok' }]);
  const broken = new ScriptedSidecar(answers);
  await new ReviewEngine({ sidecar: broken, degraded: () => undefined, ui, storagePath: '/scratch/x', tickets: new FakeTicketSource(ticket), diffs, poster: new RecordingPoster(), integration: async () => { throw new Error('git down'); } }).review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  const plain = broken.calls.find((c) => c.method === 'review/draft')!.params as Record<string, unknown>;
  assert.ok(!('integration' in plain), 'a failing integration review is the old request; the review still drafts');
});

test('The draft path sends the shared acceptanceFor criteria as `criteria`; none found means the old request', async () => {
  const answers = { 'review/draft': { status: 'awaiting_approval', decisionId: 'd1', body: 'b' } };
  const sidecar = new ScriptedSidecar(answers);
  const engine = new ReviewEngine({ sidecar, degraded: () => undefined, ui, storagePath: '/tmp/x', tickets: new FakeTicketSource(ticket), diffs, poster: new RecordingPoster(), criteria: async () => ({ lines: ['ACC-1: the SHARED criterion', 'ACC-2: another'] }) });
  await engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  const sent = sidecar.calls.find((c) => c.method === 'review/draft')!.params as Record<string, unknown>;
  assert.deepEqual(sent.criteria, ['ACC-1: the SHARED criterion', 'ACC-2: another']);
  const plain = new ScriptedSidecar(answers);
  await new ReviewEngine({ sidecar: plain, degraded: () => undefined, ui, storagePath: '/tmp/x', tickets: new FakeTicketSource({ ...ticket, description: 'no criteria here' }), diffs, poster: new RecordingPoster() }).review({ repo: 'o/r', number: 4, key: 'ABC-1' });
  assert.ok(!('criteria' in (plain.calls.find((c) => c.method === 'review/draft')!.params as object)), 'nothing assembled: the sidecar reads the ticket text as before');
});
