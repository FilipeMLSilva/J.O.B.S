// The J.O.B.S wrapper around the GitHub CLI, the way jira/client.ts wraps Jira: the ONE module the `gh` calls go through.
// Pure over the guarded `CommandRunner` (live/allowList.ts stays the authority on what `gh` may run; this file only builds allowed argv).
//
//   hosts()                 the hosts gh is signed in to, with the login per host (`gh auth status`, parsed from both streams)
//   hostFor(repo, checkout) FX3's order: the checkout's `origin` remote, then the `jobs.repo` host, then the single signed-in host
//   whoami(host)            the login on a host
//   listPrs(repos)          FX5: ONE `gh api graphql` per repo, side by side (cap 8), order kept, progressive callback
//   viewPr(repo, n)         one PR's facts and live status
//   prDiff(repo, n)         the diff, on the repo's host
//   token(host)             `gh auth token --hostname`, for the credential chain's `gh` source
//   freshRow(repo, n)       C2: the PR read again right now (one GraphQL query for its repo), with the raw merge fields; undefined when it is no longer open
//   mergeMethods / mergePr  C2: the Merge button's two calls; `mergePr` needs the person's click (github/mergeConsent.ts) and a runner that holds it
//   api(host)               the conditional `gh api` GET port (ETag / Last-Modified) the Inbox and the viewers read through
//
// Failures are told apart: gh missing, not signed in, wrong host, a proxy / network block (HTTP 999, a web page), a rate limit. Each is
// reported once through the resilience reporter with a closed kind, and thrown as a `GhError` carrying its kind.

import { GhCliApi, parseInclude, type Conditional, type GhApiPort, type GhResponse } from '../inbox/ghApi.js';
import { AccessDeniedError, RateLimitError } from '../inbox/feedTypes.js';
import type { CommandRunner } from '../live/ports.js';
import { parseAuthStatus } from '../wizard/ghStatus.js';
import { normalizeRepo, parseRepoRef } from '../repoRef.js';
import { RepoHosts } from '../repoHost.js';
import type { PrFacts } from '../viewers/prModel.js';
import { PrSource, repoTargets, targetOf, type RepoTarget } from '../viewers/prSource.js';
import type { PrGroup, PrListing, PrStatus, SeenPr } from '../viewers/types.js';
import type { PrSnap } from '../inbox/feedTypes.js';
import type { ResilienceEvent } from '../resilience/report.js';
import { GhGraphqlPort } from './ghGraphql.js';
import { FallbackPort, RestListing } from './restListing.js';
import type { GitHubPort } from './types.js';
import { reRequestArgs } from './reviewRequest.js';
import { LISTING_CONCURRENCY } from '../concurrency.js';
import type { MergeClick, UpdateClick } from './mergeConsent.js';
import type { PrRow } from '../viewers/types.js';
import type { PrCandidate } from '../review/siblings.js';
import { recordPrAction } from './outsideActions.js';

export type GhErrorKind = 'missing' | 'not-signed-in' | 'wrong-host' | 'proxy' | 'rate-limit' | 'other';

export class GhError extends Error {
  constructor(
    readonly kind: GhErrorKind,
    message: string,
    readonly host?: string,
  ) {
    super(message);
    this.name = 'GhError';
  }
}

/** What went wrong, from gh's own words (stderr, then stdout) and the exit code. Order matters: a proxy block can also say "401". */
export function classifyGhFailure(text: string, code: number): GhErrorKind {
  if (/\b999\b|<!doctype html|<html|proxy|single sign-on|\bsso\b/i.test(text)) return 'proxy';
  if (/rate limit|HTTP 429|secondary rate|abuse detection/i.test(text)) return 'rate-limit';
  if (/error connecting to|no such host|could not resolve|unknown host|ENOTFOUND|getaddrinfo|ECONNREFUSED|certificate/i.test(text)) return 'wrong-host';
  if (/not logged in|gh auth login|HTTP 401|Bad credentials|no accounts?\b|not authenticated|authentication required/i.test(text)) return 'not-signed-in';
  if (code === 127 || /ENOENT|command not found|is not recognized|not installed|cannot find the (file|path)/i.test(text)) return 'missing';
  return 'other';
}

/**
 * The text a failed gh call is classified by. A `gh api --include` answer keeps its status line and body but drops the header block:
 * GitHub's own headers name `X-GitHub-SSO` (in `Access-Control-Expose-Headers`) on every response, which is not a login page.
 */
export function failureText(stderr: string, stdout: string): string {
  const parsed = parseInclude(stdout);
  if (!parsed) return `${stderr}\n${stdout.slice(0, 400)}`;
  const statusLine = stdout.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  return `${stderr}\n${statusLine}\n${parsed.body.slice(0, 400)}`;
}

const ADVICE: Record<GhErrorKind, (host?: string) => string> = {
  missing: () => 'the GitHub CLI (gh) is not installed or not on the PATH',
  'not-signed-in': (h) => `gh is not signed in${h ? ` on ${h}` : ''}: run gh auth login${h ? ` --hostname ${h}` : ''}`,
  'wrong-host': (h) => `gh could not reach ${h ?? 'the host'}: check the host name (gh auth status lists the hosts) and the network`,
  proxy: (h) => `${h ?? 'the host'} answered through a proxy, gateway or login page (HTTP 999 or a web page): sign in there in a browser, or set the proxy`,
  'rate-limit': () => 'GitHub asked J.O.B.S to slow down (rate limit)',
  other: () => 'gh failed',
};

const REPORT_KIND: Record<Exclude<GhErrorKind, 'other'>, ResilienceEvent['kind']> = {
  missing: 'gh_transient',
  'not-signed-in': 'github_access',
  'wrong-host': 'github_access',
  proxy: 'github_html',
  'rate-limit': 'github_rate_limit',
};

export interface GhHost {
  host: string;
  login: string;
  /** False when gh lists the host but its token is no longer valid. */
  ok: boolean;
}

export interface GhDeps {
  runner: CommandRunner;
  cwd?: string | undefined;
  /** One closed event per classified failure. */
  report?: (event: ResilienceEvent) => void;
  /** `jobs.repo`. */
  configuredRepo?: () => string | undefined;
  /** Folders to read `origin` from (the workspace folder or its child checkouts, routing paths). */
  checkouts?: () => Promise<string[]>;
  trace?: (line: string) => void;
  now?: () => number;
  concurrency?: number;
  /** C2: a runner that also admits `gh pr merge` for THIS click (and only it). Absent: no merge can run through this wrapper. */
  mergeRunner?: (click: MergeClick) => CommandRunner;
  /** F2b (S5): a runner that also admits `gh pr update-branch` for THIS click (and only it). Absent: Update with main cannot run through this wrapper. */
  updateRunner?: (click: UpdateClick) => CommandRunner;
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';
export type MergeMethodSetting = 'default' | MergeMethod;

/** The merge methods a repository allows (`gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed`). */
export interface RepoMergeMethods {
  merge: boolean;
  squash: boolean;
  rebase: boolean;
}

/**
 * The method to pass: an explicit `jobs.github.mergeMethod` must be one the repo allows; `default` takes the first the repo allows in the
 * order merge, squash, rebase (gh needs a flag when it is not run in a terminal). With the allowed set unknown, `default` is a merge commit
 * and an explicit setting is passed as it is (GitHub refuses a method the repo does not allow, and says so).
 */
export function resolveMergeMethod(setting: MergeMethodSetting, allowed: RepoMergeMethods | undefined): { method: MergeMethod } | { error: string } {
  if (setting !== 'default') {
    if (allowed && !allowed[setting]) return { error: `This repository does not allow the "${setting}" merge method (jobs.github.mergeMethod). It allows: ${(['merge', 'squash', 'rebase'] as const).filter((m) => allowed[m]).join(', ') || 'none'}.` };
    return { method: setting };
  }
  if (!allowed) return { method: 'merge' };
  const first = (['merge', 'squash', 'rebase'] as const).find((m) => allowed[m]);
  return first ? { method: first } : { error: 'This repository allows no merge method at all.' };
}

export const mergeArgs = (repo: string, number: number, method: MergeMethod, headSha: string): string[] => {
  if (!Number.isInteger(number) || number <= 0) throw new Error(`refused: '${number}' is not a pull request number`);
  return ['pr', 'merge', String(number), '--repo', normalizeRepo(repo), `--${method}`, '--match-head-commit', headSha.toLowerCase()];
};
export const repoMethodsArgs = (repo: string): string[] => ['repo', 'view', normalizeRepo(repo), '--json', 'mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed'];

export function prDiffArgs(repo: string, number: number): string[] {
  if (!Number.isInteger(number) || number <= 0) throw new Error(`refused: '${number}' is not a pull request number`);
  return ['pr', 'diff', String(number), '--repo', normalizeRepo(repo)];
}

export { reRequestArgs } from './reviewRequest.js';

export const searchArgs = (key: string): string[] => ['search', 'prs', key, '--state', 'open', '--json', 'number,title,url,repository', '--limit', '50'];
export const authStatusArgs = (): string[] => ['auth', 'status'];
export const authTokenArgs = (host: string): string[] => ['auth', 'token', '--hostname', host];

// B9p: the WRITE calls of repository provisioning (provision/ghPort.ts), as pure argv builders. Create-only: there is no delete, rename, visibility-change or transfer builder here,
// and no secret builder that takes a value (a secret is only ever LISTED by name). `ref` is `owner/name`.
const apiWrite = (host: string | undefined, method: 'POST' | 'PUT', path: string, fields: string[]): string[] => ['api', ...(host ? ['--hostname', host] : []), '-X', method, path, ...fields];
const apiRead = (host: string | undefined, path: string): string[] => ['api', ...(host ? ['--hostname', host] : []), path];
export const provisionReadArgs = apiRead;
export const provisionCreateRepoArgs = (host: string | undefined, owner: string, name: string, visibility: string, description: string, asUser: boolean): string[] =>
  apiWrite(host, 'POST', asUser ? 'user/repos' : `orgs/${owner}/repos`, ['-f', `name=${name}`, ...(asUser ? ['-F', `private=${visibility.toLowerCase() === 'public' ? 'false' : 'true'}`] : ['-f', `visibility=${visibility}`]), '-f', `description=${description}`, '-F', 'auto_init=true']);
export const provisionAddTeamArgs = (host: string | undefined, owner: string, name: string, teamSlug: string, permission: string): string[] =>
  apiWrite(host, 'PUT', `orgs/${owner}/teams/${teamSlug}/repos/${owner}/${name}`, ['-f', `permission=${permission}`]);
export const provisionCreateLabelArgs = (host: string | undefined, owner: string, name: string, label: { name: string; color?: string; description?: string }): string[] =>
  apiWrite(host, 'POST', `repos/${owner}/${name}/labels`, ['-f', `name=${label.name}`, '-f', `color=${label.color ?? 'ededed'}`, ...(label.description ? ['-f', `description=${label.description}`] : [])]);
export const provisionCreateEnvironmentArgs = (host: string | undefined, owner: string, name: string, env: string): string[] => apiWrite(host, 'PUT', `repos/${owner}/${name}/environments/${encodeURIComponent(env)}`, []);
export const provisionProtectionArgs = (host: string | undefined, owner: string, name: string, p: { branch: string; requiredReviews: number; requiredChecks: string[] }): string[] =>
  apiWrite(host, 'PUT', `repos/${owner}/${name}/branches/${encodeURIComponent(p.branch)}/protection`, [
    '-F', 'enforce_admins=false', '-F', 'restrictions=null',
    ...(p.requiredReviews > 0 ? ['-F', `required_pull_request_reviews[required_approving_review_count]=${p.requiredReviews}`] : ['-F', 'required_pull_request_reviews=null']),
    ...(p.requiredChecks.length > 0 ? ['-F', 'required_status_checks[strict]=true', ...p.requiredChecks.flatMap((c) => ['-f', `required_status_checks[contexts][]=${c}`])] : ['-F', 'required_status_checks=null']),
  ]);

/** `gh auth token --hostname <host>`: the first line, or `undefined` when gh has none. No Gh instance needed (the credential chain uses this). */
export async function ghToken(runner: CommandRunner, host: string, cwd?: string): Promise<string | undefined> {
  const r = await runner.run('gh', authTokenArgs(host), { cwd });
  return r.code === 0 ? r.stdout.trim().split(/\r?\n/)[0] || undefined : undefined;
}

/**
 * The PR row for the Merge click, with how far behind its base the branch is. When that read failed (a rate limit, a fork, a base ref the
 * compare call cannot take) it is NOT "up to date": the click is refused with the reason, and nothing is merged. Fail closed.
 */
export function rowWithBehind(row: PrRow, behindBy: number | undefined): PrRow {
  if (behindBy === undefined) throw new GhError('other', 'It could not be checked whether the branch is behind main (GitHub did not answer the compare). Try again in a moment.');
  return { ...row, behindBy };
}

export class Gh {
  private signed: { at: number; hosts: GhHost[] } | undefined;
  private readonly repoHosts: RepoHosts;
  /** The runner every call goes through: a failure is classified, reported and thrown as a GhError. */
  private readonly run: CommandRunner;

  constructor(private readonly d: GhDeps) {
    const raw = d.runner;
    this.run = {
      ...(raw.resolve ? { resolve: raw.resolve.bind(raw) } : {}),
      run: async (command, args, opts) => {
        let result;
        try {
          result = await raw.run(command, args, opts);
        } catch (err) {
          // The guard's own refusal is a bug, not a gh failure: let it through untouched.
          if (err instanceof Error && /^refused:/.test(err.message)) throw err;
          const text = err instanceof Error ? `${(err as NodeJS.ErrnoException).code ?? ''} ${err.message}` : String(err);
          throw this.fail(classifyGhFailure(text, 127) === 'other' ? 'missing' : classifyGhFailure(text, 127), text, hostOf(args));
        }
        if (result.code !== 0) {
          const text = failureText(result.stderr, result.stdout);
          const kind = classifyGhFailure(text, result.code);
          // Only the failures that are about gh itself or the network are thrown here; the callers read the rest (a GraphQL error body, a 404).
          if (kind !== 'other' && kind !== 'not-signed-in') throw this.fail(kind, text, hostOf(args));
          if (kind === 'not-signed-in' && !(args[0] === 'auth' && args[1] === 'status')) throw this.fail(kind, text, hostOf(args));
        }
        return result;
      },
    };
    this.repoHosts = new RepoHosts({
      candidates: d.checkouts ?? (async () => []),
      remote: async (dir) => {
        const r = await raw.run('git', ['remote', 'get-url', 'origin'], { cwd: dir });
        return r.code === 0 ? r.stdout.trim() || undefined : undefined;
      },
      configuredRepo: d.configuredRepo ?? (() => undefined),
      ghHost: () => {
        const ok = (this.signed?.hosts ?? []).filter((h) => h.ok);
        return ok.length === 1 ? ok[0]!.host : undefined;
      },
      ...(d.now ? { now: d.now } : {}),
    });
  }

  private fail(kind: GhErrorKind, text: string, host?: string): GhError {
    const detail = text.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (kind !== 'other') {
      try {
        this.d.report?.({ kind: REPORT_KIND[kind], outcome: 'gave-up', attempts: 1, via: 'none', stage: kind === 'proxy' ? 'proxy-or-login' : kind, sample: kind === 'proxy' && /999/.test(text) ? 'HTTP 999' : kind });
      } catch {
        // reporting never breaks the call
      }
    }
    return new GhError(kind, `${ADVICE[kind](host)}${detail && kind !== 'missing' ? ` (${detail})` : ''}`, host);
  }

  /** The hosts gh is signed in to and who is signed in on each. Empty when gh is installed but signed out. Cached for a minute. */
  async hosts(force = false): Promise<GhHost[]> {
    const now = (this.d.now ?? Date.now)();
    if (!force && this.signed && now - this.signed.at < 60_000) return this.signed.hosts;
    const r = await this.run.run('gh', authStatusArgs(), { cwd: this.d.cwd });
    const parsed = parseAuthStatus(`${r.stdout}\n${r.stderr}`);
    const hosts: GhHost[] = [];
    for (const h of parsed.hosts) if (!hosts.some((x) => x.host === h.host)) hosts.push({ host: h.host.toLowerCase(), login: h.account, ok: h.ok });
    this.signed = { at: now, hosts };
    return hosts;
  }

  /** The host of a configured repo: a host in its name, the checkout's origin, the `jobs.repo` host, the single signed-in host, else github.com. */
  async hostFor(repo: string, checkout?: string): Promise<string> {
    const ref = parseRepoRef(repo);
    if (ref?.explicitHost) return ref.host;
    await this.hosts().catch(() => []);
    if (checkout) {
      const r = await this.d.runner.run('git', ['remote', 'get-url', 'origin'], { cwd: checkout }).catch(() => undefined);
      const url = r && r.code === 0 ? r.stdout.trim() : '';
      const remote = url ? parseRepoRef(url) : undefined;
      if (remote?.explicitHost) return remote.host;
    }
    await this.repoHosts.refresh();
    return this.repoHosts.hostFor(repo) ?? 'github.com';
  }

  /** `[HOST/]owner/name` with the inferred host. */
  async qualify(repo: string, checkout?: string): Promise<string> {
    const ref = parseRepoRef(repo);
    if (!ref) return repo;
    const host = await this.hostFor(repo, checkout);
    return normalizeRepo(`${host}/${ref.owner}/${ref.repo}`);
  }

  async whoami(host: string): Promise<string> {
    const r = await this.api(host).get('user');
    const login = (r.body as { login?: unknown } | null)?.login;
    if (typeof login !== 'string' || !login) throw new GhError('other', `gh api user did not say who is signed in on ${host}`, host);
    return login;
  }

  /** The conditional `gh api` GET port for a host; failures are classified. */
  api(host: string): GhApiPort {
    const inner = new GhCliApi(this.run, host, this.d.cwd);
    return {
      get: async (path: string, cond?: Conditional): Promise<GhResponse> => {
        try {
          return await inner.get(path, cond);
        } catch (err) {
          if (err instanceof GhError || err instanceof RateLimitError || err instanceof AccessDeniedError) throw err;
          const text = err instanceof Error ? err.message : String(err);
          const kind = classifyGhFailure(text, 1);
          if (kind === 'other') throw err;
          throw this.fail(kind, text, host);
        }
      },
    };
  }

  /**
   * The listing port, 2.5.1 (17.3) the default for every listing: one `gh api graphql --hostname H` call per repo; a host with no GraphQL listing
   * falls back to the REST listing (github/restListing.ts), which carries the same facts.
   */
  graphql(): GitHubPort {
    return new FallbackPort(new GhGraphqlPort(this.run, this.d.cwd), new RestListing((h) => this.api(h)), this.d.trace);
  }

  private source(): PrSource {
    return new PrSource({ apiFor: (h) => this.api(h), github: this.graphql(), ...(this.d.trace ? { trace: this.d.trace } : {}), concurrency: this.d.concurrency ?? LISTING_CONCURRENCY, ...(this.d.now ? { now: this.d.now } : {}) });
  }

  /** The read targets of configured repo names, each on its own host. */
  async targets(repos: readonly (string | undefined)[]): Promise<RepoTarget[]> {
    await this.hosts().catch(() => []);
    await this.repoHosts.refresh();
    return repoTargets(repos, undefined, (n) => this.repoHosts.hostFor(n));
  }

  async listPrs(
    repos: readonly (string | undefined)[],
    opts: { feed?: readonly PrSnap[]; seen?: Readonly<Record<string, SeenPr>>; me?: string; onGroup?: (group: PrGroup, index: number) => void } = {},
  ): Promise<{ listing: PrListing; facts: Map<string, PrFacts> }> {
    return this.source().list(await this.targets(repos), opts);
  }

  async viewPr(repo: string, number: number): Promise<{ pull: Awaited<ReturnType<PrSource['pull']>>; status: PrStatus }> {
    const target = targetOf(await this.qualify(repo));
    if (!target) throw new Error(`'${repo}' is not a GitHub repository`);
    const source = this.source();
    const [pull, status] = await Promise.all([source.pull(target, number), source.status(target, number)]);
    return { pull, status };
  }

  async prDiff(repo: string, number: number): Promise<string> {
    const r = await this.run.run('gh', prDiffArgs(await this.qualify(repo), number), { cwd: this.d.cwd });
    if (r.code !== 0) throw this.fail('other', r.stderr, undefined);
    return r.stdout;
  }

  /** C2: the PR as it is right now, read again (one GraphQL query for its repo). `undefined` when it is not among the open PRs (merged, closed). */
  async freshRow(repo: string, number: number, me?: string): Promise<PrRow | undefined> {
    const { listing } = await this.listPrs([repo], me ? { me } : {});
    const group = listing.groups[0];
    if (group?.error) throw new GhError('other', `The pull request could not be read again: ${group.error}`);
    const row = group?.rows.find((r) => r.number === number);
    if (!row) return undefined;
    // The Merge click weighs how far behind its base the branch is right now
    const target = targetOf(await this.qualify(repo));
    const behindBy = target ? await this.source().behindBy(target, number) : undefined;
    return rowWithBehind(row, behindBy);
  }

  /** Asks the reviewers to review again. A failure is `{ ok: false, reason }` with gh's own words, never an exception. */
  async requestReviewers(repo: string, number: number, logins: readonly string[]): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const r = await this.run.run('gh', reRequestArgs(await this.qualify(repo), number, logins), { cwd: this.d.cwd });
      if (r.code === 0) return { ok: true };
      const text = `${r.stderr} ${r.stdout}`.replace(/\s+/g, ' ').trim();
      return { ok: false, reason: text ? text.slice(0, 300) : `gh exited with code ${r.code}` };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** C2: what the repo allows (`undefined` when gh cannot say; the merge then says so itself). */
  async mergeMethods(repo: string): Promise<RepoMergeMethods | undefined> {
    try {
      const r = await this.run.run('gh', repoMethodsArgs(await this.qualify(repo)), { cwd: this.d.cwd });
      if (r.code !== 0) return undefined;
      const j = JSON.parse(r.stdout) as Record<string, unknown>;
      if (typeof j.mergeCommitAllowed !== 'boolean' || typeof j.squashMergeAllowed !== 'boolean' || typeof j.rebaseMergeAllowed !== 'boolean') return undefined;
      return { merge: j.mergeCommitAllowed, squash: j.squashMergeAllowed, rebase: j.rebaseMergeAllowed };
    } catch {
      return undefined;
    }
  }

  /**
   * C2: `gh pr merge`, on the person's click and nowhere else. The runner is the one that holds THIS click; if the wrapper was built without a
   * `mergeRunner` nothing can merge through it. A failure is `{ ok: false, reason }` with gh's own words, never an exception.
   */
  async mergePr(click: MergeClick, method: MergeMethod): Promise<{ ok: true } | { ok: false; reason: string }> {
    const runner = this.d.mergeRunner?.(click);
    if (!runner) return { ok: false, reason: 'Merging is not available in this window.' };
    try {
      const r = await runner.run('gh', mergeArgs(click.repo, click.number, method, click.headSha), { cwd: this.d.cwd });
      if (r.code === 0) {
        recordPrAction('merge', click.repo, click.number); // B7a M4: this merge is J.O.B.S's, so it is not "outside"
        return { ok: true };
      }
      const text = `${r.stderr} ${r.stdout}`.replace(/\s+/g, ' ').trim();
      return { ok: false, reason: text ? text.slice(0, 400) : `gh exited with code ${r.code}` };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** C3: the open PRs that mention a ticket key on one host (`gh search prs`, read-only). Any failure is an empty answer: the listing alone then decides. */
  async searchPrs(key: string, host: string): Promise<PrCandidate[]> {
    try {
      const r = await this.run.run('gh', searchArgs(key), { cwd: this.d.cwd, env: { GH_HOST: host } });
      if (r.code !== 0) return [];
      const rows = JSON.parse(r.stdout) as unknown;
      if (!Array.isArray(rows)) return [];
      const out: PrCandidate[] = [];
      for (const x of rows as Record<string, unknown>[]) {
        const repo = (x.repository as { nameWithOwner?: unknown } | undefined)?.nameWithOwner;
        if (typeof repo !== 'string' || !/^(?!\.+\/)[\w.-]+\/(?!\.+$)[\w.-]+$/.test(repo) || typeof x.number !== 'number') continue;
        out.push({ repo: `${host}/${repo}`, number: x.number, title: typeof x.title === 'string' ? x.title : '', ...(typeof x.url === 'string' ? { url: x.url } : {}) });
      }
      return out;
    } catch {
      return [];
    }
  }

  /** C3: the search on every signed-in host. */
  async searchAllHosts(key: string): Promise<PrCandidate[]> {
    const hosts = await this.hosts().catch(() => []);
    const lists = await Promise.all(hosts.filter((h) => h.ok).map((h) => this.searchPrs(key, h.host)));
    return lists.flat();
  }

  /** `gh pr ready`: a draft pull request is marked ready for review. A failure is `{ ok: false, reason }` with gh's own words. */
  async markReady(repo: string, number: number): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const r = await this.run.run('gh', ['pr', 'ready', String(number), '--repo', await this.qualify(repo)], { cwd: this.d.cwd });
      if (r.code === 0) return { ok: true };
      const text = `${r.stderr} ${r.stdout}`.replace(/\s+/g, ' ').trim();
      return { ok: false, reason: text ? text.slice(0, 400) : `gh exited with code ${r.code}` };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * "Update with main": GitHub merges the base branch into the pull request's branch (`gh pr update-branch`, a merge, never a
   * rebase; the `pulls/<n>/update-branch` API where gh is too old for it). 2.5.0 F2b (S5): it runs only through the runner that holds the person's
   * `UpdateClick` for this pull request (the allow-list checks the PR, the own-PR rule and the protected head). `conflicts` is true ONLY when
   * GitHub's own answer says the merge conflicts (`conflictsIn`); any other failure is a reason and nothing more.
   */
  async updateBranch(click: UpdateClick): Promise<{ ok: true } | { ok: false; conflicts: boolean; reason: string }> {
    const said = (r: { code: number; stdout: string; stderr: string }): string => `${r.stderr} ${r.stdout}`.replace(/\s+/g, ' ').trim();
    const runner = this.d.updateRunner?.(click);
    if (!runner) return { ok: false, conflicts: false, reason: 'Updating with main is not available in this window.' };
    try {
      const full = await this.qualify(click.repo);
      const number = click.number;
      let r = await runner.run('gh', ['pr', 'update-branch', String(number), '--repo', full], { cwd: this.d.cwd });
      if (r.code !== 0 && /unknown command|unknown flag/i.test(said(r))) {
        const ref = parseRepoRef(full);
        if (ref) r = await runner.run('gh', ['api', '--method', 'PUT', '--hostname', ref.host, `repos/${ref.owner}/${ref.repo}/pulls/${number}/update-branch`], { cwd: this.d.cwd });
      }
      if (r.code === 0) return { ok: true };
      const text = said(r);
      return { ok: false, conflicts: conflictsIn(text), reason: text ? text.slice(0, 400) : `gh exited with code ${r.code}` };
    } catch (err) {
      return { ok: false, conflicts: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  token(host: string): Promise<string | undefined> {
    return ghToken(this.run, host, this.d.cwd);
  }
}

/**
 * F2b (S8, request 18.1): GitHub's OWN answer that the base conflicts with the branch: gh's message for `update-branch`, or the API's 422
 * "merge conflict between base and head". A looser reading (any text that mentions a conflict or "not mergeable") sent an agent to push on a pull
 * request that was only behind, or whose gh failed for another reason.
 */
export function conflictsIn(text: string): boolean {
  return /cannot update pr branch due to conflicts/i.test(text) || /merge conflict between base and head/i.test(text);
}

function hostOf(args: string[]): string | undefined {
  const i = args.indexOf('--hostname');
  if (i >= 0) return args[i + 1];
  const repo = args[args.indexOf('--repo') + 1];
  const ref = args.includes('--repo') && repo ? parseRepoRef(repo) : undefined;
  return ref?.explicitHost ? ref.host : undefined;
}
