// The PR side of the live inbox: one `gh api /notifications` call says which threads changed (a 304 costs nothing
// against the rate limit), and only those pull requests are read in detail, each request conditional on its ETag.
// Scope is the user's: PRs I authored, review requested of me, mentions me, assigned to me. `participating=true`
// is GitHub's own filter for exactly those threads, so no repo list is needed.
//
// Everything here is a read through `GhApiPort` (the guarded `gh`). No model call, no `fetch`.

import { RateLimitError, type CheckSnap, type CommentSnap, type HttpState, type PrFeedPort, type PrPollResult, type PrSnap, type ReviewSnap } from './feedTypes.js';
import type { Conditional, GhApiPort, GhResponse } from './ghApi.js';
import { latestChecks } from '../github/latestChecks.js';
import { prCheckRuns, suitesNotForThePr } from '../github/prChecks.js';

export const NOTIFICATIONS_PATH = 'notifications?all=true&participating=true&per_page=50';
/** The notification reasons that put a pull request in scope. A PR already tracked stays in scope whatever its reason becomes. */
export const SCOPE_REASONS = new Set(['author', 'review_requested', 'mention', 'team_mention', 'assign']);
const MAX_DETAIL_PER_POLL = 30;
/** Review comments live in their own id space on GitHub; keep them apart from issue comments in one list. */
export const REVIEW_COMMENT_OFFSET = 1_000_000_000_000;

/** `readTo` is the newest notification time there was when this pull request was last read: nothing older needs reading again. */
type ReadSnap = PrSnap & { readTo?: string };

interface Thread {
  reason: string;
  updated_at: string;
  subject: { type?: string; url?: string; title?: string };
  repository?: { full_name?: string };
}

function arr(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function login(value: unknown): string {
  return str(obj(value).login);
}

/** `@me` as a whole word, so `@mel` and `me@x.com` do not count. */
export function mentions(body: string, me: string): boolean {
  if (!me) return false;
  const escaped = me.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w@/.-])@${escaped}(?![\\w-])`, 'i').test(body);
}

function pullNumber(url: string | undefined): number | undefined {
  const m = /\/pulls\/(\d+)$/.exec(url ?? '');
  return m ? Number(m[1]) : undefined;
}

export class GhPrFeed implements PrFeedPort {
  /** `host` is the GitHub host (`github.com` or the Enterprise host); `repoArg` builds a `gh --repo` slug from `owner/name`. */
  constructor(
    private readonly api: GhApiPort,
    private readonly host: string,
  ) {}

  compare(repo: string, from: string, to: string): Promise<unknown> {
    return this.api.get(`repos/${this.slug(repo)}/compare/${from}...${to}`).then((r) => r.body);
  }

  private slug(repo: string): string {
    return repo.startsWith(`${this.host}/`) ? repo.slice(this.host.length + 1) : repo;
  }

  private key(fullName: string, number: number): string {
    return `${this.host}/${fullName}#${number}`;
  }

  async poll(input: { prs: Record<string, PrSnap> | undefined; http: HttpState; me?: string }): Promise<PrPollResult> {
    const stats = { notModified: 0, ok: 0 };
    const etags = { ...input.http.etags };
    const http: HttpState = { ...input.http, etags };
    const prev = input.prs;

    // Who am I on this host? Once, then remembered.
    let me = input.me;
    if (!me) {
      const user = await this.cond('user', stats, etags, false);
      me = login(user.body);
      if (!me) throw new Error('gh api user did not say who is signed in');
    }

    // One call for everything. With no baseline yet there is no Last-Modified to send.
    const res = await this.api.get(NOTIFICATIONS_PATH, prev ? { lastModified: input.http.notifLastModified } : {});
    const pollIntervalSec = Number(res.headers['x-poll-interval']) || undefined;
    if (res.status === 304) {
      stats.notModified += 1;
      return { prs: prev, changed: false, http, me, pollIntervalSec, failed: [], stats };
    }
    stats.ok += 1;
    const threads = arr(res.body) as unknown as Thread[];
    const cursor = input.http.notifCursor ?? '';

    let newest = cursor;
    const targets = new Map<string, { repo: string; fullName: string; number: number; mentionAt: string | null | undefined; since: string }>();
    let ciAt = '';
    for (const t of threads) {
      const at = str(t.updated_at);
      if (at > newest) newest = at;
      if (at <= cursor) continue;
      if (t.subject?.type === 'CheckSuite') {
        if (at > ciAt) ciAt = at;
        continue;
      }
      if (t.subject?.type !== 'PullRequest') continue;
      const number = pullNumber(t.subject.url);
      const fullName = str(t.repository?.full_name);
      if (!number || !fullName) continue;
      const key = this.key(fullName, number);
      if (!SCOPE_REASONS.has(t.reason) && !prev?.[key]) continue;
      const isMention = t.reason === 'mention' || t.reason === 'team_mention';
      targets.set(key, { repo: this.repoArg(fullName), fullName, number, mentionAt: isMention ? at : undefined, since: at });
    }
    if (ciAt && prev) {
      // A check suite finished somewhere: look again at my own open PRs' checks (a 304 when nothing moved).
      for (const snap of Object.values(prev)) {
        if (snap.mine && snap.state === 'open') {
          const fullName = this.slug(snap.repo);
          const key = snap.key;
          if (!targets.has(key)) targets.set(key, { repo: snap.repo, fullName, number: snap.number, mentionAt: undefined, since: ciAt });
        }
      }
    }

    const next: Record<string, PrSnap> = {};
    for (const [key, snap] of Object.entries(prev ?? {})) {
      // A PR that was already over last time has been reported; it leaves the feed now.
      if (snap.state === 'open' || targets.has(key)) next[key] = snap;
    }
    const failed: string[] = [];
    let done = 0;
    let deferred = 0;
    for (const [key, target] of targets) {
      // Read since this change, while the cursor was held: its turn goes to one not read yet, or past 30 the rest are never reached.
      const readTo = (prev?.[key] as ReadSnap | undefined)?.readTo;
      if (readTo !== undefined && readTo >= target.since) continue;
      if (done >= MAX_DETAIL_PER_POLL) {
        deferred += 1; // not a failure: it is read on the next poll
        continue;
      }
      done += 1;
      try {
        const snap: ReadSnap = { ...(await this.readPr(key, target, prev?.[key], me, stats, etags)), readTo: newest };
        next[key] = snap;
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        failed.push(key);
      }
    }

    // The cursor and Last-Modified move only when every target was read, so a failed or waiting PR is looked at again.
    if (failed.length === 0 && deferred === 0) {
      http.notifCursor = newest;
      const lm = res.headers['last-modified'];
      if (lm) http.notifLastModified = lm;
    }
    return { prs: next, changed: true, http, me, pollIntervalSec, failed, stats };
  }

  private repoArg(fullName: string): string {
    return this.host === 'github.com' ? fullName : `${this.host}/${fullName}`;
  }

  /** A conditional GET: sends the stored ETag, records a new one, and counts 304s. */
  private async cond(path: string, stats: { notModified: number; ok: number }, etags: Record<string, string>, reuse = true): Promise<GhResponse> {
    const c: Conditional = reuse && etags[path] ? { etag: etags[path] } : {};
    const res = await this.api.get(path, c);
    if (res.status === 304) stats.notModified += 1;
    else {
      stats.ok += 1;
      const etag = res.headers['etag'];
      if (etag) etags[path] = etag;
    }
    return res;
  }

  /** Like `cond`, but a 304 with nothing cached to reuse is asked again without the condition. */
  private async resource(path: string, haveCache: boolean, stats: { notModified: number; ok: number }, etags: Record<string, string>): Promise<GhResponse> {
    const res = await this.cond(path, stats, etags, haveCache);
    if (res.status === 304 && !haveCache) {
      delete etags[path];
      return this.cond(path, stats, etags, false);
    }
    return res;
  }

  private async readPr(
    key: string,
    target: { repo: string; fullName: string; number: number; mentionAt: string | null | undefined },
    prev: PrSnap | undefined,
    me: string,
    stats: { notModified: number; ok: number },
    etags: Record<string, string>,
  ): Promise<PrSnap> {
    const base = `repos/${target.fullName}`;
    const n = target.number;

    // The four reads that do not depend on each other run together (an in-process HTTP call each, no process to start).
    const [pull, issue, inline, reviewsRes] = await Promise.all([
      this.resource(`${base}/pulls/${n}`, prev !== undefined, stats, etags),
      this.resource(`${base}/issues/${n}/comments?per_page=100`, prev !== undefined, stats, etags),
      this.resource(`${base}/pulls/${n}/comments?per_page=100`, prev !== undefined, stats, etags),
      this.resource(`${base}/pulls/${n}/reviews?per_page=100`, prev !== undefined, stats, etags),
    ]);
    let head: Pick<PrSnap, 'title' | 'url' | 'author' | 'state' | 'headSha' | 'mine' | 'reviewRequested' | 'assigned' | 'headRef' | 'labels'>;
    if (pull.status === 304 && prev) {
      head = { title: prev.title, url: prev.url, author: prev.author, state: prev.state, headSha: prev.headSha, mine: prev.mine, reviewRequested: prev.reviewRequested, assigned: prev.assigned, ...(prev.headRef ? { headRef: prev.headRef } : {}), ...(prev.labels ? { labels: prev.labels } : {}) };
    } else {
      const p = obj(pull.body);
      const author = login(p.user);
      const merged = p.merged === true || str(p.merged_at) !== '';
      head = {
        title: str(p.title),
        url: str(p.html_url),
        author,
        state: merged ? 'merged' : str(p.state) === 'closed' ? 'closed' : 'open',
        headSha: str(obj(p.head).sha),
        mine: author.toLowerCase() === me.toLowerCase(),
        reviewRequested: arr(p.requested_reviewers).some((r) => login(r).toLowerCase() === me.toLowerCase()),
        assigned: arr(p.assignees).some((a) => login(a).toLowerCase() === me.toLowerCase()),
        // For the `branch:` and `label:` ignore patterns.
        ...(str(obj(p.head).ref) ? { headRef: str(obj(p.head).ref) } : {}),
        ...(arr(p.labels).length > 0 ? { labels: arr(p.labels).map((l) => str(l.name)).filter(Boolean) } : {}),
      };
    }

    const prevIssue = prev?.comments.filter((c) => c.id < REVIEW_COMMENT_OFFSET);
    const prevReview = prev?.comments.filter((c) => c.id >= REVIEW_COMMENT_OFFSET);
    const comments: CommentSnap[] = [
      ...(issue.status === 304 && prevIssue ? prevIssue : arr(issue.body).map((c) => ({ id: Number(c.id), user: login(c.user), mentionsMe: mentions(str(c.body), me) }))),
      ...(inline.status === 304 && prevReview ? prevReview : arr(inline.body).map((c) => ({
            id: REVIEW_COMMENT_OFFSET + Number(c.id),
            user: login(c.user),
            mentionsMe: mentions(str(c.body), me),
            ...(str(c.path) ? { path: str(c.path) } : {}),
            ...(Number(c.in_reply_to_id) > 0 ? { replyTo: REVIEW_COMMENT_OFFSET + Number(c.in_reply_to_id) } : {}),
          }))),
    ];

    const reviews: ReviewSnap[] =
      reviewsRes.status === 304 && prev ? prev.reviews : arr(reviewsRes.body).map((r) => ({ id: Number(r.id), user: login(r.user), state: str(r.state).toLowerCase() }));

    let checks: CheckSnap[] = [];
    if (head.headSha) {
      // The path carries the SHA, so a new head is a new resource and never a stale 304.
      // A snapshot stored before one-run-per-check (a name listed twice) is read again, not kept on a 304.
      const fresh = prev !== undefined && prev.prChecksOnly === true && new Set(prev.checks.map((c) => c.name)).size === prev.checks.length;
      const checksRes = await this.resource(`${base}/commits/${head.headSha}/check-runs?per_page=100`, prev?.headSha === head.headSha && fresh, stats, etags);
      // A workflow run on the head commit that was not started for the pull request (by hand, on a timer) is not one of its checks
      const outside = checksRes.status === 304 && prev ? new Set<number>() : suitesNotForThePr((await this.cond(`${base}/actions/runs?head_sha=${head.headSha}&per_page=100`, stats, etags, false).catch(() => ({ body: undefined }))).body);
      checks =
        checksRes.status === 304 && prev
          ? prev.checks
          : latestChecks(prCheckRuns(checksRes.body, outside).map((c) => ({ name: str(c.name), conclusion: str(c.status) === 'completed' && str(c.conclusion) ? str(c.conclusion) : null, at: str(c.started_at) })));
    }

    return {
      key,
      repo: target.repo,
      number: n,
      ...head,
      mentionAt: target.mentionAt !== undefined ? target.mentionAt : (prev?.mentionAt ?? null),
      comments,
      reviews,
      checks,
      prChecksOnly: true,
    };
  }
}
