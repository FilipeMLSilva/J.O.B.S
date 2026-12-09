// J.O.B.S's own GitHub client: REST (`HttpGhApi`, the same `GhApiPort` the Inbox feed uses, with ETag and 304) and ONE GraphQL
// query per repo for the PRs Viewer. Over HTTPS to the configured host; the credential comes from the chain in credentials.ts.
// vscode-free. Read-only: this class has no write method.

import { AccessDeniedError, RateLimitError } from '../inbox/feedTypes.js';
import type { Conditional, GhApiPort, GhResponse } from '../inbox/ghApi.js';
import type { CredentialChain, CredentialSourceName } from './credentials.js';
import { EpisodeReporter } from './episodes.js';
import { latestChecks } from './latestChecks.js';
import { requiredFromGraphql, withRequiredChecks } from './requiredChecks.js';
import { HtmlInsteadOfJsonError, HttpClient, isProxyBlock, looksLikeHtml, messageOf, type HttpResponse } from './http.js';
import type { GitHubPort, OpenPr, PrReviewLite, RepoRefLite } from './types.js';

export interface Endpoints {
  rest: string;
  graphql: string;
}

/**
 * `https://api.github.com` for github.com; the host with an `api.` prefix, and `/graphql`, for GitHub Enterprise Cloud with data residency (`<name>.ghe.com`,
 * such a host has no `/api/v3`); `https://<host>/api/v3` and `/api/graphql` for GitHub Enterprise Server.
 */
export function endpointsFor(host: string): Endpoints {
  const h = host.toLowerCase();
  if (h === 'github.com') return { rest: 'https://api.github.com', graphql: 'https://api.github.com/graphql' };
  if (isGheCom(h)) return { rest: `https://api.${h}`, graphql: `https://api.${h}/graphql` };
  return { rest: `https://${host}/api/v3`, graphql: `https://${host}/api/graphql` };
}

/** A GitHub Enterprise Cloud host with data residency: `<name>.ghe.com` (not `ghe.com` itself, not its `api.` host). */
export function isGheCom(host: string): boolean {
  return /^(?!api\.)[a-z0-9-]+\.ghe\.com$/i.test(host);
}

export interface GitHubClientOptions {
  http: HttpClient;
  credentials: CredentialChain;
  /** Replaces the endpoints of a host (a sandbox or a test loopback). */
  endpointOverride?: (host: string) => Endpoints | undefined;
  /** Pages of 50 PRs read per repo at most. Default 6. */
  maxPages?: number;
  /** The the maintainers report per episode of trouble (the factory shares it with the HTTP layer). Default: its own, reporting through the host's sink. */
  episodes?: EpisodeReporter;
  /** For the trace: where the credential came from, never the token. */
  trace?: (line: string) => void;
}

export { OPEN_PRS_QUERY } from './queries.js';
import { OPEN_PRS_QUERY } from './queries.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const nodes = (v: unknown): Json[] => arr(obj(v).nodes);
const loginOf = (v: unknown): string => str(obj(v).login);

const CONCLUSION: Record<string, string> = { SUCCESS: 'success', FAILURE: 'failure', NEUTRAL: 'neutral', SKIPPED: 'skipped', CANCELLED: 'cancelled', TIMED_OUT: 'timed_out', ACTION_REQUIRED: 'action_required', STALE: 'stale', STARTUP_FAILURE: 'failure' };
const STATUS_CONTEXT: Record<string, string | null> = { SUCCESS: 'success', FAILURE: 'failure', ERROR: 'failure', PENDING: null, EXPECTED: null };

function review(n: Json): PrReviewLite {
  const commit = str(obj(n.commit).oid);
  return { author: loginOf(n.author), state: str(n.state).toUpperCase(), submittedAt: str(n.submittedAt), ...(commit ? { commit } : {}) };
}

/** One GraphQL pull request node as an `OpenPr`. Tolerant: a missing field is an empty one. */
export function mapPrNode(n: Json, viewer: string): OpenPr {
  const me = viewer.toLowerCase();
  const commit = obj(nodes(n.commits)[0]?.commit);
  // Ruling 2026-11-20: the author's last commit that is not a merge, so the merge commit "Update with main" makes is not read as a push
  // that answered feedback. A two-parent commit whose second parent is in the base's recent history is a merge FROM THE BASE; one whose second parent
  // is not found there is UNKNOWN (an old base head, or another branch). Neither clears "Comments to address": wrongly keeping a reminder is safer
  // than wrongly hiding feedback. Falls back to the head commit when every recent commit is such a merge.
  // The query no longer fetches the base's last 100 commits: nothing read them (no two-parent commit ever counts as an answering push).
  const isMerge = (c: Json): boolean => Number(obj(c.parents).totalCount ?? 0) >= 2;
  const authored = nodes(n.recentCommits).map((x) => obj(x.commit)).filter((c) => !isMerge(c) && str(c.committedDate));
  const lastCommitAt = str(authored[authored.length - 1]?.committedDate) || str(commit.committedDate);
  const rollup = obj(commit.statusCheckRollup);
  // One result per check name, its newest run (a superseded, cancelled run no longer reads as a failure).
  const reported = latestChecks(nodes(rollup.contexts).flatMap((c) => {
    if (str(c.__typename) === 'CheckRun') return [{ name: str(c.name), conclusion: str(c.status) === 'COMPLETED' ? (CONCLUSION[str(c.conclusion)] ?? 'failure') : null, at: str(c.startedAt) }];
    if (str(c.__typename) === 'StatusContext') return [{ name: str(c.context), conclusion: STATUS_CONTEXT[str(c.state)] ?? null }];
    return [];
  }));
  // A required check of the base branch that has not reported yet is waiting, never left out (github/requiredChecks.ts).
  // A QUEUED, WAITING or PENDING run has not started; one in progress or finished has; a status context was reported by a CI system.
  const checksStarted = nodes(rollup.contexts).some((c) => str(c.__typename) === 'StatusContext' || (str(c.__typename) === 'CheckRun' && ['IN_PROGRESS', 'COMPLETED'].includes(str(c.status))));
  // When the oldest check still running started (each check's newest run), so "pending too long" counts from it, not from the commit's own date
  const runningStarts = latestChecks(nodes(rollup.contexts).filter((c) => str(c.__typename) === 'CheckRun').map((c) => ({ name: str(c.name), conclusion: str(c.status) === 'COMPLETED' ? 'done' : null, at: str(c.startedAt), started: str(c.startedAt) })))
    .filter((c) => c.conclusion === null && c.started)
    .map((c) => c.started)
    .sort();
  const checksSince = runningStarts[0];
  const checks = withRequiredChecks(reported, requiredFromGraphql(n.baseRef));
  const requested = nodes(n.reviewRequests).map((r) => loginOf(r.requestedReviewer) || str(obj(r.requestedReviewer).name)).filter(Boolean);
  const mineReviews = nodes(n.reviews).map(review).filter((r) => r.author.toLowerCase() === me);
  const mineComments = nodes(n.comments).filter((c) => loginOf(c.author).toLowerCase() === me).map((c) => ({ at: str(c.createdAt) }));
  const fb = feedbackOf(loginOf(n.author), nodes(n.reviews), nodes(n.comments));
  const merge = str(n.mergeable);
  return {
    number: Number(n.number),
    title: str(n.title),
    ...(str(n.bodyText) ? { body: str(n.bodyText).slice(0, 4000) } : {}),
    url: str(n.url),
    author: loginOf(n.author),
    createdAt: str(n.createdAt),
    isDraft: n.isDraft === true,
    headRefName: str(n.headRefName),
    headSha: str(n.headRefOid),
    baseRefName: str(n.baseRefName),
    labels: nodes(n.labels).map((l) => str(l.name)).filter(Boolean),
    mergeable: merge === 'MERGEABLE' ? true : merge === 'CONFLICTING' ? false : null,
    mergeState: str(n.mergeStateStatus).toLowerCase() || 'unknown',
    reviewDecision: str(n.reviewDecision),
    latestReviews: nodes(n.latestReviews).map(review),
    latestDecisive: nodes(n.latestOpinionatedReviews).map(review),
    requested,
    lastCommitAt,
    checksStarted,
    ...(checksSince ? { checksSince } : {}),
    checkState: str(rollup.state),
    checks,
    viewerComments: mineComments,
    viewerReviews: mineReviews,
    commentCount: Number(obj(n.comments).totalCount ?? 0) + Number(obj(n.reviewThreads).totalCount ?? 0),
    totalThreads: Number(obj(n.reviewThreads).totalCount ?? 0),
    unresolvedThreads: nodes(n.reviewThreads).filter((t) => t.isResolved !== true).length,
    ...(fb.feedbackAt ? { feedbackAt: fb.feedbackAt, feedbackBy: fb.feedbackBy } : {}),
    ...(fb.authorAt ? { authorRepliedAt: fb.authorAt } : {}),
  };
}

const isBot = (author: unknown): boolean => str(obj(author).__typename) === 'Bot' || /\[bot\]$/i.test(loginOf(author));

/**
 * The newest feedback from
 * someone other than the author (a review that commented or requested changes, or a conversation comment; never a bot's), and the author's newest
 * reply (their comment or review). Approvals are not feedback to address; unresolved threads under an approval are counted elsewhere.
 */
export function feedbackOf(author: string, reviews: readonly Json[], comments: readonly Json[]): { feedbackAt?: string; feedbackBy?: string; authorAt?: string } {
  const a = author.toLowerCase();
  const t = (x: string): number => (Number.isFinite(Date.parse(x)) ? Date.parse(x) : 0);
  let feedbackAt: string | undefined;
  let feedbackBy: string | undefined;
  let authorAt: string | undefined;
  const see = (who: unknown, at: string, counts: boolean): void => {
    if (!at || isBot(who)) return;
    const login = loginOf(who);
    if (!login) return;
    if (login.toLowerCase() === a) {
      if (!authorAt || t(at) > t(authorAt)) authorAt = at;
    } else if (counts && (!feedbackAt || t(at) > t(feedbackAt))) {
      feedbackAt = at;
      feedbackBy = login;
    }
  };
  for (const r of reviews) {
    const state = str(r.state).toUpperCase();
    see(r.author, str(r.submittedAt), state === 'COMMENTED' || state === 'CHANGES_REQUESTED');
  }
  for (const c of comments) see(c.author, str(c.createdAt), true);
  return { ...(feedbackAt ? { feedbackAt, feedbackBy } : {}), ...(authorAt ? { authorAt } : {}) };
}

export { REVIEW_THREADS_QUERY } from './queries.js';
import { REVIEW_THREADS_QUERY } from './queries.js';

export class GitHubNotConfigured extends Error {
  constructor(host: string) {
    super(`No GitHub credential for ${host}. Sign in to ${host} in VS Code (J.O.B.S: Sign in to GitHub), or store a token (J.O.B.S: Set GitHub token), or run: gh auth login --hostname ${host}`);
    this.name = 'GitHubNotConfigured';
  }
}

export class GitHubClient implements GitHubPort {
  private readonly viewers = new Map<string, string>();
  private readonly episodes: EpisodeReporter;

  constructor(private readonly o: GitHubClientOptions) {
    this.episodes = o.episodes ?? new EpisodeReporter('github');
  }

  endpoints(host: string): Endpoints {
    return this.o.endpointOverride?.(host) ?? endpointsFor(host);
  }

  /** Sends one authorised request; on a 401 it drops that credential and tries the next source once. */
  async send(host: string, method: 'GET' | 'POST', url: string, extra: Record<string, string> = {}, body?: string, inlineWaitMs?: number): Promise<{ res: HttpResponse; source: CredentialSourceName }> {
    for (let pass = 0; ; pass++) {
      const cred = await this.o.credentials.resolve(host);
      if (!cred) {
        this.episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'no-credential' });
        throw new GitHubNotConfigured(host);
      }
      const res = await this.o.http.request({ method, url, headers: { authorization: `Bearer ${cred.token}`, accept: 'application/vnd.github+json', ...extra }, ...(body !== undefined ? { body } : {}), ...(inlineWaitMs !== undefined ? { maxInlineWaitMs: inlineWaitMs } : {}) });
      if (res.status === 401 && !looksLikeHtml(res)) {
        this.viewers.delete(host); // whoever was signed in, it is no longer known to be them
        this.o.trace?.(`[jobs-github] ${host} refused the credential from ${cred.source} (401)`);
        // Ask the sources again once (a re-login behind the cache gives a new token), retry once, then report.
        if (pass === 0 && (await this.o.credentials.refresh(host, cred))) {
          this.episodes.file('access', { outcome: 'recovered', attempts: 2, via: 'next-source', stage: 'refused', sample: 'HTTP 401', subject: cred.source });
          continue;
        }
        this.o.credentials.invalidate(host);
        this.episodes.file('access', { outcome: 'gave-up', attempts: pass + 1, via: 'none', stage: 'refused', sample: 'HTTP 401', subject: cred.source });
        throw new Error(`HTTP 401: ${host} refused the credential from ${cred.source}${messageOf(res.text) ? ` (${messageOf(res.text)})` : ''}. Sign in again or store a new token.`);
      }
      // A permission 403 (a rate limit never gets here) may be a stale token: the sources are asked again once, and a NEW token retries.
      if (res.status === 403 && pass === 0 && (await this.o.credentials.reprobe(host, cred))) {
        this.episodes.file('access', { outcome: 'recovered', attempts: 2, via: 'next-source', stage: 'permission', sample: 'HTTP 403', subject: cred.source });
        continue;
      }
      if (res.status >= 200 && res.status < 300 && !looksLikeHtml(res)) {
        if (isJsonOrEmpty(res.text)) this.episodes.settle();
        else this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'not-json', sample: `HTTP ${res.status}` });
      }
      else if (res.status === 403) this.episodes.file('access', { outcome: 'gave-up', attempts: pass + 1, via: 'none', stage: 'permission', sample: 'HTTP 403', subject: cred.source });
      else if (isProxyBlock(res)) this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: `HTTP ${res.status}` });
      return { res, source: cred.source };
    }
  }

  /** A REST GET port for one host, with the ETag / 304 contract of `GhApiPort`. */
  rest(host: string, opts: { inlineRateLimit?: boolean } = {}): GhApiPort {
    return new HttpGhApi(this, host, opts.inlineRateLimit === false ? 0 : undefined);
  }

  async whoami(host: string): Promise<string> {
    const known = this.viewers.get(host);
    if (known) return known;
    const r = await this.rest(host).get('user');
    const login = loginOf(r.body);
    if (!login) throw new Error(`${host} did not say who is signed in`);
    this.viewers.set(host, login);
    return login;
  }

  /** Forget the remembered credential (a new sign-in or token): the next call asks the chain from the top. */
  resetCredentials(host?: string): void {
    this.o.credentials.reset(host);
    if (host) this.viewers.delete(host);
    else this.viewers.clear();
  }

  /** Where the credential for a host came from (after the first call). */
  sourceOf(host: string): CredentialSourceName | undefined {
    return this.o.credentials.sourceOf(host);
  }

  /** Unresolved threads on the pages after the first, for one pull request. A page that cannot be read stops the count (never throws). */
  private async moreUnresolved(host: string, url: string, id: string, cursor: string): Promise<number> {
    let unresolved = 0;
    let after: string | null = cursor || null;
    for (let page = 0; page < 20 && after; page++) {
      try {
        const { res } = await this.send(host, 'POST', url, { 'content-type': 'application/json' }, JSON.stringify({ query: REVIEW_THREADS_QUERY, variables: { id, after } }));
        const conn = obj(obj(obj(obj(parseJsonBody(res, host)).data).node).reviewThreads);
        unresolved += nodes(conn).filter((t) => t.isResolved !== true).length;
        const info = obj(conn.pageInfo);
        after = info.hasNextPage === true && str(info.endCursor) ? str(info.endCursor) : null;
      } catch {
        break;
      }
    }
    return unresolved;
  }

  async listOpenPrs(repo: RepoRefLite): Promise<{ viewer: string; prs: OpenPr[] }> {
    const [owner, name] = repo.slug.split('/');
    const url = this.endpoints(repo.host).graphql;
    const prs: OpenPr[] = [];
    let viewer = '';
    let after: string | null = null;
    for (let page = 0; page < (this.o.maxPages ?? 6); page++) {
      const { res } = await this.send(repo.host, 'POST', url, { 'content-type': 'application/json' }, JSON.stringify({ query: OPEN_PRS_QUERY, variables: { owner, name, after } }));
      const parsed = parseJsonBody(res, repo.host);
      if (res.status >= 400) throw httpError(res, parsed, repo.host, repo.slug);
      const errors = arr(obj(parsed).errors);
      const data = obj(obj(parsed).data);
      if (!data.repository) {
        // GraphQL answers a limit or a refusal with HTTP 200 and an `errors` list.
        const kinds = errors.map((e) => str(e.type));
        const first = errors.map((e) => str(e.message)).find(Boolean) ?? '';
        if (kinds.includes('RATE_LIMITED')) throw new RateLimitError(`GraphQL: ${first.slice(0, 200) || 'rate limit'}`, undefined, 429);
        if (kinds.includes('FORBIDDEN')) this.episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'graphql-forbidden', sample: 'HTTP 403' });
        if (kinds.includes('FORBIDDEN')) throw new AccessDeniedError(403, repo.host, repo.slug, /saml|sso/i.test(first), first);
        const why = errors.map((e) => str(e.message)).filter(Boolean).join('; ');
        throw new Error(`${repo.host}/${repo.slug}: ${why || 'the repository was not found or is not visible to this credential'}`);
      }
      viewer = loginOf(data.viewer) || viewer;
      if (viewer) this.viewers.set(repo.host, viewer);
      const conn = obj(obj(data.repository).pullRequests);
      for (const n of nodes(conn)) {
        if (!(Number.isInteger(Number(n.number)) && Number(n.number) > 0)) continue;
        const pr = mapPrNode(n, viewer);
        // More than 100 review threads: the rest are read page by page, so the count is the whole count.
        const threads = obj(n.reviewThreads);
        const more = obj(threads.pageInfo);
        if (more.hasNextPage === true && str(n.id)) pr.unresolvedThreads += await this.moreUnresolved(repo.host, url, str(n.id), str(more.endCursor));
        prs.push(pr);
      }
      const info = obj(conn.pageInfo);
      if (info.hasNextPage !== true || !str(info.endCursor)) break;
      after = str(info.endCursor);
    }
    return { viewer, prs };
  }
}

/** A 2xx body the callers can read: empty, or JSON. */
function isJsonOrEmpty(text: string): boolean {
  if (text.trim() === '') return true;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function parseJsonBody(res: HttpResponse, host: string): unknown {
  if (res.status === 304) return undefined;
  if (isProxyBlock(res)) throw new HtmlInsteadOfJsonError(host, res.status);
  if (res.text.trim() === '') return null;
  try {
    return JSON.parse(res.text);
  } catch {
    throw new HtmlInsteadOfJsonError(host, res.status);
  }
}

/** A 403 that is not a rate limit (the HTTP layer already threw those): the account may not do this. */
function accessDenied(res: HttpResponse, host: string, resource: string | undefined, parsed: unknown): AccessDeniedError {
  const detail = str(obj(parsed).message) || messageOf(res.text);
  const header = res.headers['x-github-sso'] ?? '';
  const ssoUrl = /url=(\S+)/.exec(header)?.[1]?.replace(/[;,]$/, '');
  return new AccessDeniedError(403, host, resource, header !== '' || /saml|sso/i.test(detail), detail, ssoUrl);
}

function httpError(res: HttpResponse, parsed: unknown, host?: string, resource?: string): Error {
  if (res.status === 403 && host) return accessDenied(res, host, resource, parsed);
  const m = str(obj(parsed).message);
  return new Error(`HTTP ${res.status}: ${m.slice(0, 200) || 'no message'}`);
}

/** `GhApiPort` over HTTP: what `GhCliApi` was, minus the process per call. */
export class HttpGhApi implements GhApiPort {
  constructor(
    private readonly client: GitHubClient,
    private readonly host: string,
    /** 0 = a rate limit is thrown at once (the caller owns the backoff); undefined = short waits are served here. */
    private readonly inlineWaitMs?: number,
  ) {}

  async get(path: string, cond: Conditional = {}): Promise<GhResponse> {
    const url = `${this.client.endpoints(this.host).rest}/${path.replace(/^\//, '')}`;
    const extra: Record<string, string> = {};
    if (cond.etag) extra['if-none-match'] = cond.etag;
    if (cond.lastModified) extra['if-modified-since'] = cond.lastModified;
    const { res } = await this.client.send(this.host, 'GET', url, extra, undefined, this.inlineWaitMs);
    if (res.status === 304) return { status: 304, headers: res.headers, body: undefined };
    const parsed = parseJsonBody(res, this.host);
    if (res.status >= 200 && res.status < 300) return { status: res.status, headers: res.headers, body: parsed };
    // A rate limit never gets here (the HTTP layer threw it as a RateLimitError, with its wait). A 403 that does is a refusal of this account.
    if (res.status === 403) throw accessDenied(res, this.host, /^\/?repos\/([^/?]+\/[^/?]+)/.exec(path)?.[1], parsed);
    throw httpError(res, parsed);
  }
}
