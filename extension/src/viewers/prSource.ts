// Reads every open pull request of every configured repo, read-only, through the same guarded `gh api` the Inbox feed uses
// (`GhApiPort`). A pull request the Inbox feed already tracks (same head commit) is NOT read again: its reviews, checks and
// comment counts come from the feed's snapshot, so the viewer adds only the list call and the mergeability read. Nothing
// here writes, and nothing names a merge.

import { requiredFromRest, withRequiredChecks } from '../github/requiredChecks.js';
import type { GhApiPort } from '../inbox/ghApi.js';
import { RateLimitError, type PrSnap } from '../inbox/feedTypes.js';
import type { GitHubPort, OpenPr } from '../github/types.js';
import { LISTING_CONCURRENCY, mapLimit } from '../concurrency.js';
import { ghRepoArg, parseRepoRef } from '../repoRef.js';
import { ciOf, deriveRow, mergeOf, myApprovalStands, reviewOf, seenOf, type PrFacts } from './prModel.js';
import type { PrGroup, PrListing, PrRow, PrStatus, SeenPr } from './types.js';
import { latestChecks } from '../github/latestChecks.js';
import { prCheckRuns, readSuitesNotForThePr } from '../github/prChecks.js';

export interface RepoTarget {
  host: string;
  /** `owner/name` */
  slug: string;
  /** `[HOST/]owner/name` for `gh --repo`. */
  repoArg: string;
}

/** Configured repo names (`jobs.repo`, `jobs.routing.repos[].name`) as read targets, deduplicated, bad ones dropped. */
/** `hostOf` (FX3) gives a repo its own host (its checkout's remote, `jobs.repo`'s host, the signed-in host) before `defaultHost` is used. */
export function repoTargets(names: readonly (string | undefined)[], defaultHost?: string, hostOf?: (name: string) => string | undefined): RepoTarget[] {
  const out = new Map<string, RepoTarget>();
  for (const name of names) {
    if (!name) continue;
    const ref = parseRepoRef(name);
    if (!ref) continue;
    const inferred = ref.explicitHost ? undefined : hostOf?.(name);
    const host = ref.explicitHost ? ref.host : (inferred ?? defaultHost ?? ref.host).toLowerCase();
    const slug = `${ref.owner}/${ref.repo}`;
    const key = `${host}/${slug}`.toLowerCase();
    if (!out.has(key)) out.set(key, { host, slug, repoArg: host === 'github.com' ? slug : `${host}/${slug}` });
  }
  return [...out.values()];
}

/** A `[HOST/]owner/name` string (a PR opened from a toast) as a read target. */
export function targetOf(repo: string): RepoTarget | undefined {
  const ref = parseRepoRef(repo);
  return ref ? { host: ref.host, slug: `${ref.owner}/${ref.repo}`, repoArg: ghRepoArg(ref) } : undefined;
}

function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}
function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
const login = (v: unknown): string => str(obj(v).login);

const MAX_PER_REPO = 60;

export interface PrSourceDeps {
  /** REST reads (Status, one PR's facts, and the fallback listing). */
  apiFor: (host: string) => GhApiPort;
  /** J.O.B.S's own GitHub client: when present, a listing is ONE GraphQL query per repo instead of 1+5M REST calls. */
  github?: GitHubPort;
  now?: () => number;
  /** One line per repo read, with its time (FX5: the editor listing took minutes and nobody could see where). */
  trace?: (line: string) => void;
  /** Concurrent repo reads. Default 8. */
  concurrency?: number;
}

/** An `OpenPr` from the GraphQL read as the facts the row is derived from. */
export function factsOfOpenPr(pr: OpenPr): PrFacts {
  const stamp = (iso: string): number => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : 0;
  };
  const changes = pr.latestDecisive.filter((r) => r.state === 'CHANGES_REQUESTED').sort((a, b) => stamp(b.submittedAt) - stamp(a.submittedAt))[0];
  const mine = [...pr.viewerReviews.map((r) => r.submittedAt), ...pr.viewerComments.map((c) => c.at)].filter((x) => stamp(x) > 0).sort((a, b) => stamp(b) - stamp(a))[0];
  // Your own reviews, oldest first, with their states (a dismissed approval reads DISMISSED here).
  const myReviews = [...pr.viewerReviews].sort((a, b) => stamp(a.submittedAt) - stamp(b.submittedAt)).map((r) => ({ user: r.author, state: r.state }));
  return {
    number: pr.number,
    title: pr.title,
    ...(pr.body ? { body: pr.body } : {}),
    author: pr.author,
    url: pr.url,
    createdAt: pr.createdAt,
    headSha: pr.headSha,
    headRef: pr.headRefName,
    draft: pr.isDraft,
    requested: pr.requested,
    reviews: pr.latestDecisive.map((r) => ({ user: r.author, state: r.state.toLowerCase(), ...(r.commit ? { commit: r.commit } : {}), ...(r.submittedAt ? { at: r.submittedAt } : {}) })),
    checks: pr.checks,
    commentCount: pr.commentCount,
    mergeable: pr.mergeable,
    mergeableState: pr.mergeState,
    labels: pr.labels,
    ...(pr.lastCommitAt ? { lastCommitAt: pr.lastCommitAt } : {}),
    ...(typeof pr.checksStarted === 'boolean' ? { checksStarted: pr.checksStarted } : {}),
    ...(pr.checksSince ? { checksSince: pr.checksSince } : {}),
    ...(changes?.submittedAt ? { changesRequestedAt: changes.submittedAt } : {}),
    ...(mine ? { myActivityAt: mine } : {}),
    myApproved: myApprovalStands(myReviews, myReviews[0]?.user ?? ''),
    unresolvedThreads: pr.unresolvedThreads,
    ...(pr.feedbackAt ? { feedbackAt: pr.feedbackAt, ...(pr.feedbackBy ? { feedbackBy: pr.feedbackBy } : {}) } : {}),
    ...(pr.authorRepliedAt ? { authorRepliedAt: pr.authorRepliedAt } : {}),
  };
}

/** A failure that means "this host has no GraphQL here" (an old Enterprise server), not "the read failed": the REST listing is tried instead. */
const NO_GRAPHQL = /HTTP (404|400|405)|doesn't exist|cannot query|not supported/i;

function checkRuns(body: unknown, outside: ReadonlySet<number> = new Set()): { name: string; conclusion: string | null }[] {
  // One result per check name, its newest run (github/latestChecks.ts). only the pull request's own runs (github/prChecks.ts).
  return latestChecks(prCheckRuns(body, outside).map((c) => ({ name: str(c.name), conclusion: str(c.status) === 'completed' && str(c.conclusion) ? str(c.conclusion) : null, at: str(c.started_at) })));
}

export class PrSource {
  private readonly meByHost = new Map<string, string>();
  private readonly now: () => number;
  /** Each base branch's required checks (rulesets and branch protection), read at most every 10 minutes. */
  private readonly requiredCache = new Map<string, { at: number; names: string[] }>();

  /** The checks the base branch requires; a read that fails (no rights, an old server) is an empty list, never a stop. */
  private async requiredChecks(api: GhApiPort, slug: string, base: string): Promise<string[]> {
    if (!base) return [];
    const key = `${slug}@${base}`;
    const hit = this.requiredCache.get(key);
    if (hit && this.now() - hit.at < 10 * 60_000) return hit.names;
    const branch = encodeURIComponent(base);
    const rules = await api.get(`repos/${slug}/rules/branches/${branch}`).then((r) => r.body, () => undefined);
    const protection = await api.get(`repos/${slug}/branches/${branch}/protection/required_status_checks`).then((r) => r.body, () => undefined);
    const names = requiredFromRest(rules, protection);
    this.requiredCache.set(key, { at: this.now(), names });
    return names;
  }

  constructor(private readonly deps: PrSourceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** A new sign-in or token. The remembered identity belongs to the old account. */
  resetIdentity(): void {
    this.meByHost.clear();
  }

  private async me(host: string, known?: string): Promise<string> {
    if (known) return known;
    const cached = this.meByHost.get(host);
    if (cached) return cached;
    const who = login((await this.deps.apiFor(host).get('user')).body);
    if (!who) throw new Error(`gh api user did not say who is signed in on ${host}`);
    this.meByHost.set(host, who);
    return who;
  }

  /** Every open PR of every target, grouped by repo. A repo that cannot be read is a group with an error, never a silent gap. */
  async list(
    targets: readonly RepoTarget[],
    opts: { feed?: readonly PrSnap[]; seen?: Readonly<Record<string, SeenPr>>; me?: string; onGroup?: (group: PrGroup, index: number) => void } = {},
  ): Promise<{ listing: PrListing; facts: Map<string, PrFacts> }> {
    const known = new Map((opts.feed ?? []).map((s) => [s.key, s]));
    const factsByKey = new Map<string, PrFacts>();
    let me = opts.me ?? '';
    const readOne = async (t: RepoTarget, index: number): Promise<PrGroup> => {
      const started = this.now();
      const group = await readGroup(t);
      this.deps.trace?.(`[jobs-prs] ${t.repoArg} ${group.error ? 'failed' : 'read'} in ${Math.max(0, this.now() - started)} ms (${group.rows.length} PRs, ${this.deps.github ? 'graphql' : 'rest'})`);
      try {
        opts.onGroup?.(group, index);
      } catch {
        // a drawing failure must not fail the read
      }
      return group;
    };
    const readGroup = async (t: RepoTarget): Promise<PrGroup> => {
      try {
        if (this.deps.github) {
          try {
            const { viewer, prs } = await this.deps.github.listOpenPrs({ host: t.host, slug: t.slug });
            if (viewer) me = opts.me || viewer;
            const rows = prs.slice(0, MAX_PER_REPO).map((pr) => {
              const facts = factsOfOpenPr(pr);
              const key = `${t.host}/${t.slug}#${pr.number}`;
              factsByKey.set(key, facts);
              return { ...deriveRow(facts, t.repoArg, me, opts.seen?.[key], this.now()), key };
            });
            return { repo: t.repoArg, rows, host: t.host };
          } catch (err) {
            if (!(err instanceof Error) || err instanceof RateLimitError || !NO_GRAPHQL.test(err.message)) throw err;
            // An old Enterprise server without this GraphQL schema: the REST listing still works.
          }
        }
        const who = await this.me(t.host, opts.me);
        me = who;
        return { repo: t.repoArg, rows: await this.readRepo(t, who, known, opts.seen ?? {}, factsByKey), host: t.host };
      } catch (err) {
        return {
          repo: t.repoArg,
          rows: [],
          error: err instanceof Error ? err.message : String(err),
          host: t.host,
          ...(err instanceof RateLimitError ? { rateLimited: err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {} } : {}),
        };
      }
    };
    // The repos are independent, so they run side by side with a cap (FX5); the result keeps the order of `targets`.
    const began = this.now();
    const groups = await mapLimit(targets, this.deps.concurrency ?? LISTING_CONCURRENCY, readOne);
    this.deps.trace?.(`[jobs-prs] ${targets.length} repos listed in ${Math.max(0, this.now() - began)} ms (cap ${this.deps.concurrency ?? LISTING_CONCURRENCY})`);
    return { listing: { me, fetchedAt: this.now(), groups }, facts: factsByKey };
  }

  private async readRepo(t: RepoTarget, me: string, known: Map<string, PrSnap>, seen: Readonly<Record<string, SeenPr>>, factsByKey: Map<string, PrFacts>): Promise<PrRow[]> {
    const api = this.deps.apiFor(t.host);
    const list = arr((await api.get(`repos/${t.slug}/pulls?state=open&per_page=100`)).body).slice(0, MAX_PER_REPO);
    const rows: PrRow[] = [];
    for (const item of list) {
      const number = Number(item.number);
      if (!Number.isInteger(number) || number <= 0) continue;
      const key = `${t.host}/${t.slug}#${number}`;
      const headSha = str(obj(item.head).sha);
      const snap = known.get(key);
      const reuse = snap && snap.headSha === headSha && snap.state === 'open' ? snap : undefined;
      const detail = obj((await api.get(`repos/${t.slug}/pulls/${number}`)).body);
      const reviews = reuse
        ? reuse.reviews.map((r) => ({ user: r.user, state: r.state }))
        : arr((await api.get(`repos/${t.slug}/pulls/${number}/reviews?per_page=100`)).body).map((r) => ({ user: login(r.user), state: str(r.state), ...(str(r.commit_id) ? { commit: str(r.commit_id) } : {}), ...(str(r.submitted_at) ? { at: str(r.submitted_at) } : {}) }));
      const reported = reuse ? reuse.checks.map((c) => ({ name: c.name, conclusion: c.conclusion })) : headSha ? checkRuns((await api.get(`repos/${t.slug}/commits/${headSha}/check-runs?per_page=100`)).body, await readSuitesNotForThePr((path) => api.get(path), t.slug, headSha)) : [];
      const checks = withRequiredChecks(reported, await this.requiredChecks(api, t.slug, str(obj(item.base).ref)));
      const commentCount = reuse
        ? reuse.comments.length
        : arr((await api.get(`repos/${t.slug}/issues/${number}/comments?per_page=100`)).body).length + arr((await api.get(`repos/${t.slug}/pulls/${number}/comments?per_page=100`)).body).length;
      const facts: PrFacts = {
        number,
        title: str(item.title),
        author: login(item.user),
        url: str(item.html_url),
        createdAt: str(item.created_at),
        headSha,
        headRef: str(obj(item.head).ref),
        draft: item.draft === true,
        requested: arr(detail.requested_reviewers).map((r) => login(r)).filter(Boolean),
        reviews,
        checks,
        commentCount,
        mergeable: typeof detail.mergeable === 'boolean' ? detail.mergeable : null,
        mergeableState: str(detail.mergeable_state) || undefined,
      };
      factsByKey.set(key, facts);
      rows.push({ ...deriveRow(facts, t.repoArg, me, seen[key], this.now()), key });
    }
    return rows;
  }

  /** The Status action: a live, read-only read of one PR. */
  async status(t: RepoTarget, number: number): Promise<PrStatus> {
    const api = this.deps.apiFor(t.host);
    const pull = obj((await api.get(`repos/${t.slug}/pulls/${number}`)).body);
    const headSha = str(obj(pull.head).sha);
    const reviews = arr((await api.get(`repos/${t.slug}/pulls/${number}/reviews?per_page=100`)).body).map((r) => ({ user: login(r.user), state: str(r.state).toLowerCase() }));
    const reported = headSha ? checkRuns((await api.get(`repos/${t.slug}/commits/${headSha}/check-runs?per_page=100`)).body, await readSuitesNotForThePr((path) => api.get(path), t.slug, headSha)) : [];
    const checks = withRequiredChecks(reported, await this.requiredChecks(api, t.slug, str(obj(pull.base).ref)));
    const behind = await readBehindBy(api, t.slug, str(obj(pull.base).ref), headSha);
    return buildStatus(
      t.repoArg,
      number,
      headSha,
      checks,
      reviews,
      typeof pull.mergeable === 'boolean' ? pull.mergeable : null,
      str(pull.mergeable_state) || undefined,
      arr(pull.requested_reviewers).map((r) => login(r)).filter(Boolean),
      pull.draft === true,
      behind,
    );
  }

  /** How many commits the pull request's branch is behind its base right now; undefined when it cannot be told. */
  async behindBy(t: RepoTarget, number: number): Promise<number | undefined> {
    try {
      const api = this.deps.apiFor(t.host);
      const pull = obj((await api.get(`repos/${t.slug}/pulls/${number}`)).body);
      return await readBehindBy(api, t.slug, str(obj(pull.base).ref), str(obj(pull.head).sha));
    } catch {
      return undefined;
    }
  }

  /** One PR's own facts (title, head ref and sha, author), for an action that starts from a `{repo, number}`. */
  async pull(t: RepoTarget, number: number): Promise<{ title: string; headRef: string; headSha: string; baseRef: string; author: string; url: string; state: string }> {
    const pull = obj((await this.deps.apiFor(t.host).get(`repos/${t.slug}/pulls/${number}`)).body);
    return { title: str(pull.title), headRef: str(obj(pull.head).ref), headSha: str(obj(pull.head).sha), baseRef: str(obj(pull.base).ref), author: login(pull.user), url: str(pull.html_url), state: str(pull.state) };
  }

  /** What to store as "seen" for a listed PR. */
  seenFor(facts: PrFacts, row: PrRow): SeenPr {
    return seenOf(row, facts, this.now());
  }
}

export function buildStatus(
  repo: string,
  number: number,
  headSha: string,
  checks: { name: string; conclusion: string | null }[],
  reviews: { user: string; state: string }[],
  mergeable: boolean | null,
  mergeableState: string | undefined,
  requested: string[],
  draft: boolean,
  behindBy?: number,
): PrStatus {
  const ci = ciOf(checks);
  const review = reviewOf(reviews, requested);
  const merge = mergeOf(mergeable, mergeableState);
  const blockers: string[] = [];
  if (draft) blockers.push('it is a draft');
  if (ci.state === 'failing') blockers.push(`failing checks: ${ci.failing.join(', ')}`);
  if (ci.state === 'pending') blockers.push('checks are still running');
  if (review === 'changes_requested') blockers.push('changes were requested');
  if (review === 'pending' || review === 'none') blockers.push(requested.length > 0 ? `waiting for review from ${requested.join(', ')}` : 'no approving review yet');
  if (merge === 'conflicts') blockers.push('merge conflicts with the base branch');
  // Behind its base is a blocker even where branch protection does not require an up-to-date branch
  if (merge === 'behind' || (behindBy ?? 0) > 0) blockers.push(behindBy ? `the branch is ${behindBy} commit${behindBy === 1 ? '' : 's'} behind its base` : 'the branch is behind its base');
  if (merge === 'blocked' && blockers.length === 0) blockers.push('branch protection blocks the merge');
  return { repo, number, headSha, ci: ci.state, checks, reviews, merge, blockers, ...(behindBy !== undefined ? { behindBy } : {}) };
}

/** Commits on `base` that `head` does not have (GitHub compare base...head, `behind_by`). Undefined when either is missing or the read fails. */
export async function readBehindBy(api: Pick<GhApiPort, 'get'>, slug: string, base: string, head: string): Promise<number | undefined> {
  if (!base || !head) return undefined;
  try {
    const body = obj((await api.get(`repos/${slug}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`)).body);
    return typeof body.behind_by === 'number' ? body.behind_by : undefined;
  } catch {
    return undefined;
  }
}
