// The REST fallback of the PR listing. GraphQL (one query per repo) is the listing; a host that has no such schema (an old Enterprise
// server) answers 404 / 400 / "doesn't exist", and the listing is then read through REST. The REST answer is turned into the SAME GraphQL node shape and
// run through `mapPrNode`, so every fact the GraphQL path sets (`checksStarted`, feedback, `lastCommitAt`, the viewer's own reviews, labels, the
// body, the required checks, `latestDecisive`) is computed by the one function and cannot drift. vscode-free. Read-only: GET calls only.
//
// One fact REST cannot give: whether a review thread is RESOLVED (REST review comments carry no resolved flag). The threads are counted (a root
// review comment is a thread) and all read as resolved, so `unresolvedThreads` is 0, which never blocks a merge (the same as the old REST listing,
// which left it absent). `totalThreads` and `commentCount` are exact.

import { RateLimitError } from '../inbox/feedTypes.js';
import type { GhApiPort } from '../inbox/ghApi.js';
import { mapPrNode } from './client.js';
import { requiredFromRest } from './requiredChecks.js';
import { prCheckRuns, readSuitesNotForThePr } from './prChecks.js';
import type { GitHubPort, OpenPr, RepoRefLite } from './types.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const upper = (v: unknown): string => str(v).toUpperCase();

/** A failure that means "this host has no GraphQL here" (an old Enterprise server), not "the read failed". */
export const NO_GRAPHQL = /HTTP (404|400|405)|doesn't exist|cannot query|not supported/i;

/** A REST user as a GraphQL actor: the login, and `Bot` for an app (the feedback rule never counts a bot). */
const actor = (u: unknown): Json => ({ login: str(obj(u).login), __typename: str(obj(u).type) === 'Bot' ? 'Bot' : 'User' });

/** The raw REST answers for ONE pull request. */
export interface RestPrParts {
  /** An item of `pulls?state=open`, or the detail (`pulls/N`): the detail wins where it has the field. */
  item: Json;
  detail: Json;
  reviews: Json[];
  issueComments: Json[];
  reviewComments: Json[];
  commits: Json[];
  checkRuns: Json[];
  statuses: Json[];
  required: string[];
}

/** The decisive states of a review (a comment-only review decides nothing). */
const DECISIVE = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

function reviewNode(r: Json, withCommit: boolean): Json {
  const oid = str(r.commit_id);
  return { author: actor(r.user), state: upper(r.state), submittedAt: str(r.submitted_at), ...(withCommit && oid ? { commit: { oid } } : {}) };
}

/** One REST pull request as a GraphQL node, for `mapPrNode`. Pure. */
export function restNode(p: RestPrParts): Json {
  const { item, detail } = p;
  const pick = (k: string): unknown => (detail[k] !== undefined ? detail[k] : item[k]);
  const head = obj(pick('head'));
  const base = obj(pick('base'));
  const mergeable = pick('mergeable');
  const requested = [
    ...arr(pick('requested_reviewers')).map((u) => ({ requestedReviewer: { __typename: 'User', login: str(u.login) } })),
    ...arr(pick('requested_teams')).map((t) => ({ requestedReviewer: { __typename: 'Team', name: str(t.name) } })),
  ];
  // Reviews, oldest first: the newest review of each reviewer (any state) and the newest decisive one, as GraphQL's latestReviews / latestOpinionatedReviews.
  const reviews = p.reviews.filter((r) => upper(r.state) !== 'PENDING');
  const newest = (list: readonly Json[]): Json[] => {
    const by = new Map<string, Json>();
    for (const r of list) by.set(str(obj(r.user).login).toLowerCase(), r);
    return [...by.values()];
  };
  const latestReviews = newest(reviews);
  const latestDecisive = newest(reviews.filter((r) => DECISIVE.has(upper(r.state))));
  // Threads: a root review comment (no `in_reply_to_id`) starts one. REST has no resolved flag (see the file header).
  const threads = p.reviewComments.filter((c) => c.in_reply_to_id === undefined || c.in_reply_to_id === null);
  // Commits, oldest first: the last ten, with their parent counts, and the head commit with its checks.
  const commitNode = (c: Json): Json => ({ committedDate: str(obj(obj(c.commit).committer).date) || str(obj(obj(c.commit).author).date), parents: { totalCount: arr(c.parents).length } });
  const contexts = [
    ...p.checkRuns.map((c) => ({ __typename: 'CheckRun', name: str(c.name), status: upper(c.status), conclusion: upper(c.conclusion), startedAt: str(c.started_at) })),
    ...p.statuses.map((s) => ({ __typename: 'StatusContext', context: str(s.context), state: upper(s.state) })),
  ];
  const headCommit = p.commits[p.commits.length - 1];
  const rollup = rollupState(contexts);
  return {
    id: str(item.node_id) || str(detail.node_id),
    number: item.number ?? detail.number,
    title: str(pick('title')),
    url: str(pick('html_url')),
    createdAt: str(pick('created_at')),
    isDraft: pick('draft') === true,
    headRefName: str(head.ref),
    headRefOid: str(head.sha),
    baseRefName: str(base.ref),
    mergeable: mergeable === true ? 'MERGEABLE' : mergeable === false ? 'CONFLICTING' : 'UNKNOWN',
    mergeStateStatus: upper(pick('mergeable_state')) || 'UNKNOWN',
    reviewDecision: latestDecisive.some((r) => upper(r.state) === 'CHANGES_REQUESTED') ? 'CHANGES_REQUESTED' : latestDecisive.some((r) => upper(r.state) === 'APPROVED') ? 'APPROVED' : '',
    bodyText: str(pick('body')),
    baseRef: { branchProtectionRule: { requiredStatusCheckContexts: p.required } },
    author: actor(pick('user')),
    labels: { nodes: arr(pick('labels')).map((l) => ({ name: str(l.name) })) },
    reviewRequests: { nodes: requested },
    latestReviews: { nodes: latestReviews.map((r) => reviewNode(r, false)) },
    latestOpinionatedReviews: { nodes: latestDecisive.map((r) => reviewNode(r, true)) },
    reviews: { nodes: reviews.slice(-50).map((r) => reviewNode(r, false)) },
    comments: { totalCount: p.issueComments.length, nodes: p.issueComments.slice(-50).map((c) => ({ author: actor(c.user), createdAt: str(c.created_at) })) },
    reviewThreads: { totalCount: threads.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads.map(() => ({ isResolved: true })) },
    recentCommits: { nodes: p.commits.slice(-10).map((c) => ({ commit: commitNode(c) })) },
    commits: { nodes: headCommit ? [{ commit: { ...commitNode(headCommit), statusCheckRollup: { state: rollup, contexts: { nodes: contexts } } } }] : [] },
  };
}

/** GraphQL's `statusCheckRollup.state` from the contexts: FAILURE when any failed, PENDING while any has not finished, else SUCCESS; '' for none. */
function rollupState(contexts: readonly Json[]): string {
  if (contexts.length === 0) return '';
  const failed = contexts.some((c) => (str(c.__typename) === 'CheckRun' ? ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(str(c.conclusion)) : ['FAILURE', 'ERROR'].includes(str(c.state))));
  if (failed) return 'FAILURE';
  const open = contexts.some((c) => (str(c.__typename) === 'CheckRun' ? str(c.status) !== 'COMPLETED' : ['PENDING', 'EXPECTED'].includes(str(c.state))));
  return open ? 'PENDING' : 'SUCCESS';
}

/** A read that may fail without failing the listing (a missing right, an old server): `[]` or `undefined`. */
async function soft<T>(read: Promise<T>, otherwise: T): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof RateLimitError) throw err;
    return otherwise;
  }
}

/**
 * The pull request listing over REST, read-only. 1 call for the list, then per pull request: the detail, reviews, issue comments, review comments,
 * commits, check runs and statuses (7 calls), plus the required checks once per base branch. Slow; the fallback, never the default.
 */
export class RestListing {
  constructor(
    private readonly apiFor: (host: string) => GhApiPort,
    private readonly maxPages = 6,
    private readonly perPage = 50,
  ) {}

  async listOpenPrs(repo: RepoRefLite): Promise<{ viewer: string; prs: OpenPr[] }> {
    const api = this.apiFor(repo.host);
    const viewer = str(obj((await api.get('user')).body).login);
    const required = new Map<string, string[]>();
    const prs: OpenPr[] = [];
    for (let page = 1; page <= this.maxPages; page++) {
      const items = arr((await api.get(`repos/${repo.slug}/pulls?state=open&per_page=${this.perPage}&page=${page}`)).body);
      for (const item of items) {
        const number = Number(item.number);
        if (!Number.isInteger(number) || number <= 0) continue;
        const detail = obj((await api.get(`repos/${repo.slug}/pulls/${number}`)).body);
        const sha = str(obj(item.head).sha);
        const baseRef = str(obj(item.base).ref);
        const list = (path: string): Promise<Json[]> => soft(api.get(path).then((r) => arr(r.body)), []);
        const [reviews, issueComments, reviewComments, commits] = await Promise.all([
          list(`repos/${repo.slug}/pulls/${number}/reviews?per_page=100`),
          list(`repos/${repo.slug}/issues/${number}/comments?per_page=100`),
          list(`repos/${repo.slug}/pulls/${number}/comments?per_page=100`),
          this.commits(api, repo.slug, number),
        ]);
        const outside = sha ? await readSuitesNotForThePr((path) => api.get(path), repo.slug, sha) : new Set<number>();
        const checkRuns = sha ? await soft(api.get(`repos/${repo.slug}/commits/${sha}/check-runs?per_page=100`).then((r) => prCheckRuns(r.body, outside)), []) : [];
        const statuses = sha ? await soft(api.get(`repos/${repo.slug}/commits/${sha}/status`).then((r) => arr(obj(r.body).statuses)), []) : [];
        if (!required.has(baseRef) && baseRef) required.set(baseRef, await this.required(api, repo.slug, baseRef));
        prs.push(mapPrNode(restNode({ item, detail, reviews, issueComments, reviewComments, commits, checkRuns, statuses, required: required.get(baseRef) ?? [] }), viewer));
      }
      if (items.length < this.perPage) break;
    }
    return { viewer, prs };
  }

  /** The pull request's commits, oldest first, up to 250 (GitHub's own limit), 100 a page. */
  private async commits(api: GhApiPort, slug: string, number: number): Promise<Json[]> {
    const all: Json[] = [];
    for (let page = 1; page <= 3; page++) {
      const got = await soft(api.get(`repos/${slug}/pulls/${number}/commits?per_page=100&page=${page}`).then((r) => arr(r.body)), []);
      all.push(...got);
      if (got.length < 100) break;
    }
    return all;
  }

  private async required(api: GhApiPort, slug: string, base: string): Promise<string[]> {
    const branch = encodeURIComponent(base);
    const rules = await soft(api.get(`repos/${slug}/rules/branches/${branch}`).then((r) => r.body), undefined);
    const protection = await soft(api.get(`repos/${slug}/branches/${branch}/protection/required_status_checks`).then((r) => r.body), undefined);
    return requiredFromRest(rules, protection);
  }
}

/**
 * GraphQL first, REST when the host has no GraphQL schema for the listing (`NO_GRAPHQL`). A rate limit, a refusal or any other failure is the
 * primary's own and is thrown as it is: the REST listing costs about 8 calls per pull request and is never a way around a limit.
 */
export class FallbackPort implements GitHubPort {
  constructor(
    private readonly primary: GitHubPort,
    private readonly rest: RestListing,
    private readonly trace?: (line: string) => void,
  ) {}

  whoami(host: string): Promise<string> {
    return this.primary.whoami(host);
  }

  async listOpenPrs(repo: RepoRefLite): Promise<{ viewer: string; prs: OpenPr[] }> {
    try {
      return await this.primary.listOpenPrs(repo);
    } catch (err) {
      if (!(err instanceof Error) || err instanceof RateLimitError || !NO_GRAPHQL.test(err.message)) throw err;
      this.trace?.(`[jobs-prs] ${repo.host}/${repo.slug}: no GraphQL listing here (${err.message.slice(0, 80)}); reading through REST`);
      return this.rest.listOpenPrs(repo);
    }
  }
}
