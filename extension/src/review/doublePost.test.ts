//

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardedRunner } from '../live/allowList.js';
import { FakeTicketSource } from '../live/fakePorts.js';
import type { CommandRunner } from '../live/ports.js';
import { fromConfirm } from '../viewers/approvals.js';
import { PrActions } from '../viewers/prActions.js';
import { PrSource, repoTargets } from '../viewers/prSource.js';
import { engineReviewDrafter } from '../viewers/reviewDrafter.js';
import { MemorySeenStore } from '../viewers/seenStore.js';
import { sidecarBreakage } from '../viewers/services.js';
import { ReviewEngine, type ReviewUi } from './engine.js';
import { GhReviewPoster } from './ghReview.js';

const STORAGE = 'storage';
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const quiet: ReviewUi = { info: () => undefined, warn: () => undefined, error: () => undefined, approvalWaiting: () => undefined };

interface DraftRecord {
  key: string;
  repo: string;
  number: number;
  body: string;
  posted: boolean;
  posting?: number;
  verdict?: string;
  bare?: boolean;
}

/** The sidecar's review records (review_rpc.rs): stage, answer, verdict, authorised, claim, release, posted, draftState. */
class FakeReviewSidecar {
  readonly drafts = new Map<string, DraftRecord>();
  readonly approved = new Set<string>();
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  /** Called after `review/authorized` has read the records (the sweep's snapshot is taken). */
  onAuthorized?: () => void;
  /** A method answered with an error (or a fixed answer) instead of the record logic. */
  readonly override = new Map<string, unknown>();

  async request<T>(method: string, raw: unknown): Promise<T> {
    const p = raw as Record<string, unknown>;
    this.calls.push({ method, params: p });
    await delay(1);
    if (this.override.has(method)) {
      const v = this.override.get(method);
      if (v instanceof Error) throw v;
      return v as T;
    }
    const id = String(p.decisionId ?? p.id ?? '');
    const record = this.drafts.get(id);
    switch (method) {
      case 'review/stage': {
        const decisionId = `${String(p.key)}:review:${String(p.repo)}#${String(p.prNumber)}:${this.drafts.size}`;
        this.drafts.set(decisionId, { key: String(p.key), repo: String(p.repo), number: Number(p.prNumber), body: String(p.body), posted: false });
        return { status: 'awaiting_approval', decisionId } as T;
      }
      case 'decision/answer':
        if ((p.answer as { option?: number }).option === 1) this.approved.add(id);
        return {} as T;
      case 'review/verdict':
        if (!record) return { status: 'unknown' } as T;
        if (record.posted) return { status: 'posted' } as T;
        if (record.posting) return { status: 'posting' } as T;
        record.verdict = String(p.verdict);
        record.bare = p.bare === true && p.verdict === 'approve';
        return { status: 'recorded' } as T;
      case 'review/authorized': {
        const authorized = [...this.drafts.entries()]
          .filter(([d, r]) => this.approved.has(d) && !r.posted && !r.posting)
          .map(([d, r]) => ({ decisionId: d, key: r.key, repo: r.repo, number: r.number, body: r.body, runId: 'review-abc', ...(r.verdict ? { verdict: r.verdict, bare: r.bare === true } : {}) }));
        this.onAuthorized?.();
        return { authorized, waiting: 0 } as T;
      }
      case 'review/claim':
        if (!record) return { status: 'unknown' } as T;
        if (record.posted) return { status: 'posted' } as T;
        if (record.posting) return { status: 'posting' } as T;
        record.posting = Date.now();
        return { status: 'claimed' } as T;
      case 'review/release':
        if (record) delete record.posting;
        return { status: 'released' } as T;
      case 'review/posted':
        if (record) {
          record.posted = true;
          delete record.posting;
        }
        return { status: 'recorded' } as T;
      case 'review/draftState':
        return (record ? { status: 'known', posted: record.posted, posting: record.posting !== undefined, verdict: record.verdict } : { status: 'unknown' }) as T;
      case 'viewers/breakage':
        return { incidentReport: 'report.md' } as T;
      default:
        throw new Error(`not scripted: ${method}`);
    }
  }

  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
}

/** `gh pr review` that takes a while (about 1 s in real life) and records what it was asked. */
class SlowGh implements CommandRunner {
  readonly reviews: { number: string; flag: string; body: string }[] = [];
  onRun?: () => void;
  constructor(private readonly ms = 15) {}
  async run(_command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    this.onRun?.();
    await delay(this.ms);
    this.reviews.push({ number: args[2]!, flag: args[5]!, body: args[7]! });
    return { code: 0, stdout: '', stderr: '' };
  }
}

const ticket = { id: 'ABC-1', title: 't', description: '', repo: 'o/r', labels: [] };

function engineOver(sidecar: FakeReviewSidecar, gh: SlowGh): ReviewEngine {
  return new ReviewEngine({ sidecar, degraded: () => undefined, ui: quiet, storagePath: STORAGE, tickets: new FakeTicketSource(ticket), diffs: { diff: async () => '' }, poster: new GhReviewPoster(new GuardedRunner(gh), undefined) });
}

function drafterOver(sidecar: FakeReviewSidecar, gh: SlowGh, postWait: { maxWaitMs?: number; pollMs?: number } = { pollMs: 5 }) {
  return engineReviewDrafter({ sidecar, storagePath: STORAGE, tickets: new FakeTicketSource(ticket), diffs: { diff: async () => '' }, poster: new GhReviewPoster(new GuardedRunner(gh), undefined), postWait });
}

async function stage(sidecar: FakeReviewSidecar, number: number, body = `review of #${number}`): Promise<string> {
  const a = await sidecar.request<{ decisionId: string }>('review/stage', { storagePath: STORAGE, key: 'ABC-1', repo: 'o/r', prNumber: number, body });
  return a.decisionId;
}

test('two review engines (the watcher and the viewers drafter) over one sidecar post one approved draft once, with its verdict', async () => {
  const sidecar = new FakeReviewSidecar();
  const gh = new SlowGh();
  const id = await stage(sidecar, 4);
  await sidecar.request('review/verdict', { storagePath: STORAGE, decisionId: id, verdict: 'approve' });
  await sidecar.request('decision/answer', { id, answer: { kind: 'chosen', option: 1 } });
  const [a, b] = await Promise.all([engineOver(sidecar, gh).postApproved(), engineOver(sidecar, gh).postApproved()]);
  assert.equal(gh.reviews.length, 1, 'one approval, one review on GitHub');
  assert.equal(gh.reviews[0]!.flag, '--approve');
  assert.deepEqual([...a, ...b], [{ decisionId: id, posted: true }], 'the other engine was refused the claim and posted nothing');
  assert.equal(sidecar.drafts.get(id)!.posted, true);
  // A later sweep (the watcher firing again) finds nothing to post.
  assert.deepEqual(await engineOver(sidecar, gh).postApproved(), []);
  assert.equal(gh.reviews.length, 1);
});

test('three concurrent postFromChat calls with the ledger watcher firing: each is posted once with Approve, none as a comment, no false failure', async () => {
  const sidecar = new FakeReviewSidecar();
  const gh = new SlowGh(20);
  const A = 'ghe.example.test/acme/widget-api';
  const B = 'ghe.example.test/acme/widget-web';
  const C = 'ghe.example.test/acme/widget-mobile';
  // The approvals are answered one after the other, as a person would.
  let queue = Promise.resolve();
  const choose = async (): Promise<number> => {
    const turn = queue.then(() => delay(7));
    queue = turn;
    await turn;
    return 0;
  };
  const breakage: string[] = [];
  const actions = new PrActions({
    source: new PrSource({ apiFor: () => ({ get: async (path: string) => ({ status: 200, body: { title: `[ABC-${/pulls\/(\d+)/.exec(path)?.[1]}] part`, head: { ref: 'x', sha: 'a'.repeat(40) }, base: { ref: 'main' }, user: { login: 'bob-dev' }, state: 'open' } }) }) as never }),
    targets: () => repoTargets([A, B, C]),
    drafter: drafterOver(sidecar, gh),
    approvals: fromConfirm({ confirm: async () => true, choose }),
    seen: new MemorySeenStore(),
    trace: () => undefined,
    breakage: async (action, stage) => (breakage.push(`${action}/${stage}`), 'report.md'),
  });
  // review/panel.ts: 500 ms after any ledger change its own engine sweeps; here it fires every few ms for the whole run.
  const watcher = engineOver(sidecar, gh);
  let running = true;
  const watching = (async () => {
    while (running) {
      await watcher.postApproved();
      await delay(3);
    }
  })();
  const outs = await Promise.all([actions.postFromChat(A, 189, 'backend ok', 'approve'), actions.postFromChat(B, 112, 'booking ok', 'approve'), actions.postFromChat(C, 191, 'management ok', 'approve')]);
  running = false;
  await watching;
  assert.deepEqual(outs.map((o) => o.status), ['posted', 'posted', 'posted'], JSON.stringify(outs));
  assert.equal(gh.reviews.length, 3, `exactly three reviews: ${JSON.stringify(gh.reviews)}`);
  assert.deepEqual(gh.reviews.map((r) => r.number).sort(), ['112', '189', '191']);
  assert.ok(gh.reviews.every((r) => r.flag === '--approve'), 'none as --comment');
  assert.deepEqual(breakage, []);
});

test('post(decisionId) that joins a sweep started before its approval still reports posted once its own post is done', async () => {
  const sidecar = new FakeReviewSidecar();
  const gh = new SlowGh(20);
  const drafter = drafterOver(sidecar, gh);
  const first = await stage(sidecar, 1);
  const second = await stage(sidecar, 2);
  // The second post starts while the first one's sweep is posting: that sweep read `review/authorized` before the second approval.
  let late: Promise<unknown> | undefined;
  gh.onRun = () => {
    late ??= drafter.post(second, { verdict: 'approve' });
  };
  const one = await drafter.post(first, { verdict: 'request-changes' });
  assert.deepEqual(one, { posted: true });
  assert.deepEqual(await late, { posted: true }, 'not "the review engine did not post it"');
  assert.deepEqual(gh.reviews.map((r) => `${r.number}${r.flag}`), ['1--request-changes', '2--approve']);
});

test('post(decisionId) whose draft another poster holds waits for that post and reports it; it never posts it again', async () => {
  const sidecar = new FakeReviewSidecar();
  const gh = new SlowGh(40);
  const drafter = drafterOver(sidecar, gh);
  const id = await stage(sidecar, 7);
  // The ledger watcher sweeps the moment the approval is in the ledger and takes the claim first.
  const watcher = engineOver(sidecar, gh);
  let watched: Promise<unknown> | undefined;
  const answer = sidecar.request.bind(sidecar);
  sidecar.request = async <T>(method: string, params: unknown): Promise<T> => {
    const out = await answer<T>(method, params);
    if (method === 'decision/answer') {
      watched = watcher.postApproved();
      while (sidecar.drafts.get(id)!.posting === undefined) await delay(1);
    }
    return out;
  };
  assert.deepEqual(await drafter.post(id, { verdict: 'approve' }), { posted: true });
  await watched;
  assert.equal(gh.reviews.length, 1);
  assert.equal(gh.reviews[0]!.flag, '--approve', 'the watcher read the verdict from the draft record');
  assert.ok(sidecar.methods().includes('review/draftState'), 'the drafter looked at the record rather than giving up');
});

test('a held post that is never confirmed fails after the bounded wait, telling the person to check before retrying', async () => {
  const sidecar = new FakeReviewSidecar();
  const gh = new SlowGh();
  const id = await stage(sidecar, 8);
  sidecar.drafts.get(id)!.posting = Date.now();
  const out = await drafterOver(sidecar, gh, { maxWaitMs: 30, pollMs: 5 }).post(id, { verdict: 'approve' });
  assert.equal(out.posted, false);
  assert.match(out.posted ? '' : out.message, /verdict could not be stored/, 'a held draft takes no new verdict');
  // With the verdict already stored, the wait is what ends it.
  const other = await stage(sidecar, 9);
  await sidecar.request('review/verdict', { storagePath: STORAGE, decisionId: other, verdict: 'approve' });
  sidecar.drafts.get(other)!.posting = Date.now();
  const waited = await drafterOver(sidecar, gh, { maxWaitMs: 30, pollMs: 5 }).post(other);
  assert.equal(waited.posted, false);
  assert.match(waited.posted ? '' : waited.message, /not confirmed as posted within .*Check the pull request/);
  assert.equal(gh.reviews.length, 0);
});

test('a verdict that cannot be stored with the draft approves nothing and posts nothing (never a silent comment)', async () => {
  const sidecar = new FakeReviewSidecar();
  const gh = new SlowGh();
  const id = await stage(sidecar, 5);
  sidecar.override.set('review/verdict', new Error('sidecar too old: method not found'));
  const out = await drafterOver(sidecar, gh).post(id, { verdict: 'approve' });
  assert.equal(out.posted, false);
  assert.ok(!sidecar.methods().includes('decision/answer'), 'the approval was not recorded');
  // Even a watcher sweep posts nothing: the decision was never approved.
  assert.deepEqual(await engineOver(sidecar, gh).postApproved(), []);
  assert.equal(gh.reviews.length, 0);
});

test('an unauthorised post (the mode lock, the kill switch) fails at once, without waiting', async () => {
  const sidecar = new FakeReviewSidecar();
  const gh = new SlowGh();
  const id = await stage(sidecar, 6);
  sidecar.override.set('review/authorized', { authorized: [], waiting: 0, refused: 'PO mode' });
  const started = Date.now();
  const out = await drafterOver(sidecar, gh, { maxWaitMs: 5_000, pollMs: 5 }).post(id, { verdict: 'approve' });
  assert.equal(out.posted, false);
  assert.match(out.posted ? '' : out.message, /mode lock, the kill switch or a missing approval/);
  assert.ok(Date.now() - started < 1_000, 'no wait when nobody holds it');
  assert.equal(gh.reviews.length, 0);
});

test('a failed post files its breakage report with the poster\'s message and the decision id', async () => {
  const sidecar = new FakeReviewSidecar();
  const actions = new PrActions({
    source: new PrSource({ apiFor: () => ({ get: async () => ({ status: 200, body: { title: '[ABC-1] x', head: { ref: 'x', sha: 'a'.repeat(40) }, base: { ref: 'main' }, user: { login: 'bob-dev' }, state: 'open' } }) }) as never }),
    targets: () => repoTargets(['ghe.example.test/acme/widget-api']),
    drafter: { draft: async () => ({ kind: 'error', message: 'n/a' }), stage: async () => ({ kind: 'staged', decisionId: 'ABC-1:review:acme/widget-api#3:h' }), post: async () => ({ posted: false, message: 'gh pr review failed: HTTP 502' }) },
    approvals: fromConfirm({ confirm: async () => true, choose: async () => 0 }),
    seen: new MemorySeenStore(),
    trace: () => undefined,
    breakage: sidecarBreakage(sidecar, STORAGE),
  });
  const out = await actions.postFromChat('ghe.example.test/acme/widget-api', 3, 'text', 'approve');
  assert.equal(out.status, 'error');
  const sent = sidecar.calls.find((c) => c.method === 'viewers/breakage')!.params;
  assert.deepEqual(sent, { storagePath: STORAGE, action: 'review-post', stage: 'post', detail: 'gh pr review failed: HTTP 502', decisionId: 'ABC-1:review:acme/widget-api#3:h' });
});
