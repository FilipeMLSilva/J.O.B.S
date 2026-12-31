// The TS-side command allow-list (defence in depth behind jobs-guard's
// Rust-side `Gate::check`, which stays the authority on *whether* an action
// may happen in the current mode). Every external process the live path
// starts goes through `GuardedRunner`, so a bug elsewhere in this folder
// cannot run a command that is not named here. Merging is named in ONE strict shape and only for a
// runner that holds the person's click on the Merge button (`github/mergeConsent.ts`, C2, 2026-10-20);
// every plain `GuardedRunner`, and every other subcommand not listed, refuses `gh pr merge` outright.
//
// C11 widened this for ad-hoc work, and only as far as it needs: a few more
// `gh pr` subcommands, one exact `gh api` shape (renaming a branch, which
// retargets its open PR), and a short list of exact `git` shapes (branch
// create/rename, a plain non-force push of one branch, read-only log/diff).
// Anything else, including `git push --force`, `git merge` and `git reset`,
// is refused.

import { OPEN_PRS_QUERY, REVIEW_THREADS_QUERY } from '../github/queries.js';
import { isResolveGrant, PR_THREADS_READ_QUERY, RESOLVE_THREAD_MUTATION, THREAD_ID_RE, type ResolveGrant } from '../github/resolveThreads.js';
import { protectedBy } from '../devagent/pipeline/branchGuard.js';
import { normalizeRepo, parseRepoRef } from '../repoRef.js';
import { isMergeClick, isUpdateClick, type MergeClick, type UpdateClick } from '../github/mergeConsent.js';
import { spendIn } from '../itsm/spendGuard.js';
import { gitGlobalOptionRefusal } from './gitCommandLine.js';
import type { CommandRunner } from './ports.js';
import type { CommandResult } from '../wizard/types.js';
import { plainRef } from './refName.js';

const GH_PREFIXES: string[][] = [
  ['issue', 'create'],
  ['issue', 'list'],
  ['issue', 'view'],
  ['pr', 'view'],
  ['pr', 'diff'],
  ['pr', 'list'],
  ['pr', 'create'],
  ['pr', 'edit'],
  ['repo', 'view'],
];

const RENAME_PATH_RE = /^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/branches\/[A-Za-z0-9._%!'()-]+\/rename$/;

/** `a..b` or `a...b` over two plain refs. */
function plainRange(value: string | undefined, dots: '..' | '...'): boolean {
  if (typeof value !== 'string') return false;
  const parts = value.split(dots);
  return parts.length === 2 && parts.every((p) => plainRef(p));
}

/** J1: the capability probe's one GraphQL query: who may be assigned an issue in a repository. Read-only. */
export const SUGGESTED_ACTORS_QUERY =
  'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){suggestedActors(capabilities:[CAN_BE_ASSIGNED],first:100){nodes{__typename ... on Bot{login} ... on User{login}}}}}';

const PLAIN_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const HOSTNAME_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:\d+)?$/;

/** `gh api graphql --hostname <host> -f query=<the one query> -F owner=<o> -F name=<n>`: nothing else on `graphql`. */
function ghGraphqlRefusal(args: string[], click?: AnyClick): string | undefined {
  // B7b (18.3): resolving a review thread after J.O.B.S's marked reply, the ONE mutation on `graphql`: `--hostname H -f query=<RESOLVE_THREAD_MUTATION> -F id=<thread node id>`,
  // allowed only for a thread id on the runner's `ResolveGrant` (the threads J.O.B.S read of the ONE pull request the job is on).
  if (args[5] === `query=${RESOLVE_THREAD_MUTATION}`) {
    const [, , hf, h, qf, , idf, id] = args;
    const shape = args.length === 8 && hf === '--hostname' && HOSTNAME_RE.test(h ?? '') && !(h ?? '').startsWith('-') && qf === '-f' && idf === '-F' && /^id=/.test(id ?? '') && THREAD_ID_RE.test((id ?? '').slice(3));
    if (!shape) return "'gh api graphql' for resolving a thread must be: --hostname <host> -f query=<the resolve mutation> -F id=<thread node id>";
    if (!isResolveGrant(click)) return "resolving a review thread needs J.O.B.S's own reading of the pull request's threads (a resolve grant): nothing else may resolve one";
    return click.threadIds.includes((id ?? '').slice(3)) ? undefined : `'${(id ?? '').slice(3)}' is not a thread of the pull request ${click.repo}#${click.number} the job is on, so it is refused`;
  }
  // The read of one pull request's threads (with the last comment of each): `--hostname H -f query=<PR_THREADS_READ_QUERY> -F owner=o -F name=n -F number=N`. Never a mutation.
  if (args[5] === `query=${PR_THREADS_READ_QUERY}`) {
    const [, , hf, h, qf, , of, o, nf, n, numf, num] = args;
    const ok = args.length === 12 && hf === '--hostname' && HOSTNAME_RE.test(h ?? '') && !(h ?? '').startsWith('-') && qf === '-f' && of === '-F' && /^owner=[A-Za-z0-9_.-]+$/.test(o ?? '') && nf === '-F' && /^name=[A-Za-z0-9_.-]+$/.test(n ?? '') && numf === '-F' && /^number=\d{1,9}$/.test(num ?? '');
    return ok ? undefined : "'gh api graphql' for a pull request's threads must be: --hostname <host> -f query=<the threads read> -F owner=<o> -F name=<n> -F number=<n>";
  }
  // FX5: the PRs listing's one query per repo, through gh: `--hostname H -f query=<OPEN_PRS_QUERY> -F owner=o -F name=n [-F after=cursor]`.
  // The document must be that exact text (so a mutation can never ride along); values cannot start with `@` (gh reads a file for those).
  if (args[5] === `query=${OPEN_PRS_QUERY}`) {
    const [, , hf, h, qf, , of, o, nf, n, af, a] = args;
    const okShape =
      (args.length === 10 || (args.length === 12 && af === '-F' && /^after=[A-Za-z0-9=_-]{1,200}$/.test(a ?? ''))) &&
      hf === '--hostname' && HOSTNAME_RE.test(h ?? '') && !(h ?? '').startsWith('-') && qf === '-f' &&
      of === '-F' && (o ?? '').startsWith('owner=') && PLAIN_NAME_RE.test((o ?? '').slice(6)) &&
      nf === '-F' && (n ?? '').startsWith('name=') && PLAIN_NAME_RE.test((n ?? '').slice(5));
    return okShape && !/mutation/i.test(args[5]!) ? undefined : "'gh api graphql' for the PR listing must be: --hostname <host> -f query=<the listing query> -F owner=<o> -F name=<n> [-F after=<cursor>]";
  }
  // The rest of a PR's review threads (more than 100): `--hostname H -f query=<REVIEW_THREADS_QUERY> -F id=<node id> [-F after=<cursor>]`.
  if (args[5] === `query=${REVIEW_THREADS_QUERY}`) {
    const [, , hf, h, qf, , idf, id, af, a] = args;
    const okThreads =
      (args.length === 8 || (args.length === 10 && af === '-F' && /^after=[A-Za-z0-9=_-]{1,200}$/.test(a ?? ''))) &&
      hf === '--hostname' && HOSTNAME_RE.test(h ?? '') && !(h ?? '').startsWith('-') && qf === '-f' &&
      idf === '-F' && /^id=[A-Za-z0-9=_-]{1,100}$/.test(id ?? '');
    return okThreads ? undefined : "'gh api graphql' for the review threads must be: --hostname <host> -f query=<the threads query> -F id=<node id> [-F after=<cursor>]";
  }
  const [, , hostFlag, host, qFlag, query, ownerFlag, owner, nameFlag, name] = args;
  const ok =
    args.length === 10 &&
    hostFlag === '--hostname' &&
    HOSTNAME_RE.test(host ?? '') &&
    !(host ?? '').startsWith('-') &&
    qFlag === '-f' &&
    query === `query=${SUGGESTED_ACTORS_QUERY}` &&
    ownerFlag === '-F' &&
    PLAIN_NAME_RE.test((owner ?? '').replace(/^owner=/, '')) &&
    (owner ?? '').startsWith('owner=') &&
    nameFlag === '-F' &&
    (name ?? '').startsWith('name=') &&
    PLAIN_NAME_RE.test((name ?? '').slice('name='.length));
  return ok ? undefined : "'gh api graphql' is allowed only as the assignable-actors probe or the PR listing queries: --hostname <host> -f query=<the probe query> -F owner=<o> -F name=<n>";
}

const API_SEG = '[A-Za-z0-9_.-]+';
const API_QUERY = String.raw`(\?[A-Za-z0-9=&_.:%-]*)?`;
/** A branch or sha as `encodeURIComponent` writes it (never an encoded dot, which could hide a `..` segment). */
const API_REF = String.raw`(?:[A-Za-z0-9._!'()-]|%(?!2[Ee])[0-9A-Fa-f]{2})+`;
/** The read-only GET routes the inbox feed and the PRs Viewer read (notifications, the signed-in user, a repo's open pull requests, and a pull request's own data). */
// And the base branch's required checks (rulesets, branch protection), GET only, so a required check that never started reads as waiting.
// And the workflow runs of a head commit (`actions/runs?head_sha=`), to tell the pull request's own checks from a run started by hand.
// One Actions run, one job or one check run by id, the evidence of jobsProveCriterion kind "ci".
const API_READ_PATH_RE = new RegExp(
  String.raw`^(notifications${API_QUERY}|user|repos/${API_SEG}/${API_SEG}|repos/${API_SEG}/${API_SEG}/(pulls|branches|pulls/\d+(/comments|/reviews|/files|/commits)?|issues/\d+/comments|compare/${API_REF}\.\.\.${API_REF}|commits/[0-9a-f]{7,40}/(check-runs|status)|actions/runs(/\d+)?|actions/jobs/\d+|check-runs/\d+|rules/branches/${API_REF}|branches/${API_REF}/protection/required_status_checks)${API_QUERY})$`,
);
const CONDITIONAL_HEADER_RE = /^(If-None-Match|If-Modified-Since): [^\r\n]{1,200}$/;

/**
 * Inbox feed: `gh api [--include] [--hostname <host>] [-H 'If-None-Match: ..' | -H 'If-Modified-Since: ..'] <path>` is a
 * plain GET of one route in `API_READ_PATH_RE` and nothing else: no `-X`, no body fields, no other header.
 */
function isReadShape(args: string[]): boolean {
  const rest = args.slice(1);
  let path: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === '--include') continue;
    if (word === '--hostname') {
      const host = rest[++i] ?? '';
      if (!HOSTNAME_RE.test(host) || host.startsWith('-')) return false;
      continue;
    }
    if (word === '-H') {
      if (!CONDITIONAL_HEADER_RE.test(rest[++i] ?? '')) return false;
      continue;
    }
    if (word.startsWith('-') || path !== undefined) return false;
    path = word;
  }
  return path !== undefined && API_READ_PATH_RE.test(path);
}

/** The one `gh api` write allowed: `gh api -X POST repos/o/r/branches/<b>/rename -f new_name=<n>`. */
function ghApiRefusal(args: string[], click?: AnyClick): string | undefined {
  if (args[1] === 'graphql') return ghGraphqlRefusal(args, click);
  if (isReadShape(args)) return undefined;
  const [, method, verb, path, flag, field] = args;
  const okShape =
    args.length === 6 &&
    method === '-X' &&
    verb === 'POST' &&
    RENAME_PATH_RE.test(path ?? '') &&
    flag === '-f' &&
    typeof field === 'string' &&
    field.startsWith('new_name=') &&
    plainRef(field.slice('new_name='.length));
  return okShape ? undefined : "'gh api' is not on the live-path allow-list (only a branch rename, and the inbox feed's read-only GETs, are)";
}

/** Exact `git` shapes for ad-hoc work. Returns why `args` is refused, or `undefined`. */
function gitRefusal(args: string[]): string | undefined {
  const globals = gitGlobalOptionRefusal(args);
  if (globals) return globals;
  const [a, b, c, d] = args;
  const ok =
    (args.length === 3 && a === 'rev-parse' && b === '--abbrev-ref' && c === 'HEAD') ||
    (args.length === 4 && a === 'rev-parse' && b === '--verify' && c === '--quiet' && /^refs\/heads\//.test(d ?? '') && plainRef(d)) ||
    (args.length === 3 && a === 'switch' && b === '-c' && plainRef(c)) ||
    (args.length === 4 && a === 'branch' && b === '-m' && plainRef(c) && plainRef(d)) ||
    (args.length === 3 && a === 'branch' && /^--set-upstream-to=origin\//.test(b ?? '') && plainRef((b ?? '').slice('--set-upstream-to='.length)) && plainRef(c)) ||
    (args.length === 2 && a === 'fetch' && b === 'origin') ||
    (args.length === 3 && a === 'remote' && b === 'get-url' && c === 'origin') || // FX3: read-only; which host a checkout's repo lives on
    (args.length === 2 && a === 'status' && b === '--porcelain') || // read-only; which checkout carries the work to promote
    (args.length === 4 && a === 'push' && b === '--set-upstream' && c === 'origin' && plainRef(d)) ||
    (args.length === 3 && a === 'log' && b === '--oneline' && plainRange(c, '..')) ||
    (args.length === 3 && a === 'diff' && b === '--name-only' && plainRange(c, '...')) ||
    (args.length === 2 && a === 'diff' && plainRange(b, '...'));
  return ok ? undefined : `'git ${args.slice(0, 2).join(' ')}' is not on the live-path allow-list`;
}

/**
 * C2, caveat 1: the `gh pr review` shapes allowed: `gh pr review <n> --repo [host/]o/r <--comment | --approve | --request-changes> --body <text>`.
 * The verdict is the person's: it is posted only after their approval click (the post carries a guard no autonomy answers, `PrActions`). Any
 * other flag makes it a different shape and is refused; merging stays unnamed (`gh pr merge` is refused outright).
 */
const REVIEW_VERDICT_FLAGS: ReadonlySet<string> = new Set(['--comment', '--approve', '--request-changes']);

function reviewRefusal(args: string[]): string | undefined {
  const [, , number, repoFlag, repo, verdict, bodyFlag, body] = args;
  const ok =
    args.length === 8 &&
    /^\d+$/.test(number ?? '') &&
    repoFlag === '--repo' &&
    parseRepoRef(repo ?? '') !== undefined &&
    REVIEW_VERDICT_FLAGS.has(verdict ?? '') &&
    bodyFlag === '--body' &&
    typeof body === 'string' &&
    body.length > 0;
  return ok ? undefined : "'gh pr review' is allowed only as: <n> --repo [host/]o/r --comment|--approve|--request-changes --body <text>";
}

/** `gh pr create`: never opens a browser, and never for the default or a protected branch as the head (the push of those is refused too). */
function prCreateRefusal(args: string[]): string | undefined {
  if (args.includes('--web') || args.includes('-w')) return "'gh pr create --web' is not allowed: J.O.B.S opens a pull request from its own arguments";
  for (let i = 2; i < args.length - 1; i++) {
    if (args[i] === '--head' || args[i] === '-H') {
      const rule = protectedBy(args[i + 1] ?? '');
      if (rule) return `'gh pr create' is refused for ${args[i + 1]}: it is a protected branch (${rule})`;
    }
  }
  return undefined;
}

const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * "Update with main" on the person's pull request: GitHub merges the base into its branch. Two shapes only, both a merge (never
 * `--rebase`, which rewrites the branch): `gh pr update-branch <n> --repo [HOST/]o/r`, or for an older gh
 * `gh api --method PUT --hostname <host> repos/o/r/pulls/<n>/update-branch`.
 */
function updateBranchRefusal(args: string[], click: AnyClick | undefined): string | undefined {
  const [, , number, repoFlag, repo] = args;
  const ok = args.length === 5 && /^\d+$/.test(number ?? '') && repoFlag === '--repo' && parseRepoRef(repo ?? '') !== undefined;
  if (!ok) return "'gh pr update-branch' is allowed only as: <n> --repo [host/]o/r (a merge, never --rebase)";
  return updateClickRefusal(click, number ?? '', repo ?? '');
}

type AnyClick = MergeClick | UpdateClick | ResolveGrant;

/**
 * F2b (review S5, floor item `no-force-or-protected-push`): the write goes to the head branch of ONE pull request, so it needs the person's
 * `UpdateClick` for exactly that pull request, the pull request must be the person's own, and its head branch must not be protected.
 */
function updateClickRefusal(click: AnyClick | undefined, number: string, repo: string): string | undefined {
  if (!isUpdateClick(click)) return "'gh pr update-branch' needs the person's click on Update with main for this pull request: nothing else may update a branch";
  if (number !== String(click.number) || normalizeRepo(repo) !== normalizeRepo(click.repo)) return "'gh pr update-branch' is allowed only for the pull request you clicked Update with main on";
  if (!click.own) return "'gh pr update-branch' is allowed only on your own pull request";
  const rule = protectedBy(click.headRef);
  if (rule) return `'gh pr update-branch' is refused for ${click.headRef}: it is a protected branch (${rule})`;
  return undefined;
}

function isUpdateBranchApi(args: string[]): boolean {
  const [, method, verb, hostFlag, host, path] = args;
  return args.length === 6 && method === '--method' && verb === 'PUT' && hostFlag === '--hostname' && HOSTNAME_RE.test(host ?? '') && !(host ?? '').startsWith('-') && /^repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+\/update-branch$/.test(path ?? '');
}

/**
 * `gh pr ready <n> --repo [HOST/]o/r`, the one shape for marking a draft pull request ready for review (the person's click on
 * "Mark ready for review", or the `pr` autonomy switch once its pipelines passed). No `--undo` (back to draft), no other flag.
 */
function readyRefusal(args: string[]): string | undefined {
  const [, , number, repoFlag, repo] = args;
  const ok = args.length === 5 && /^\d+$/.test(number ?? '') && repoFlag === '--repo' && parseRepoRef(repo ?? '') !== undefined;
  return ok ? undefined : "'gh pr ready' is allowed only as: <n> --repo [host/]o/r";
}

/**
 * C2: `gh pr merge <n> --repo [HOST/]o/r (--merge|--squash|--rebase) --match-head-commit <40 hex>`, the ONE write shape for a merge.
 * Allowed only when the runner holds a `MergeClick` (made by the Merge button and nothing else) for exactly this PR and this head commit.
 * No `--auto`, `--admin`, `--delete-branch`, no body or subject, no other flag: a different shape is a different command and is refused.
 */
function mergeRefusal(args: string[], click: AnyClick | undefined): string | undefined {
  if (!isMergeClick(click)) return "'gh pr merge' needs the person's click on the Merge button: nothing else may merge (not auto-allow, not autonomous mode, not a tool)";
  const [, , number, repoFlag, repo, method, headFlag, sha] = args;
  const ref = parseRepoRef(repo ?? '');
  const want = parseRepoRef(click.repo);
  const ok =
    args.length === 8 &&
    number === String(click.number) &&
    repoFlag === '--repo' &&
    ref !== undefined &&
    want !== undefined &&
    normalizeRepo(repo ?? '') === normalizeRepo(click.repo) &&
    (method === '--merge' || method === '--squash' || method === '--rebase') &&
    headFlag === '--match-head-commit' &&
    SHA_RE.test(sha ?? '') &&
    sha === click.headSha.toLowerCase();
  return ok ? undefined : "'gh pr merge' is allowed only as: <n> --repo [HOST/]o/r --merge|--squash|--rebase --match-head-commit <sha>, for the pull request and commit you clicked Merge on";
}

const KEY_ARG_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

/**
 * C3: `gh search prs <KEY> --state open --json number,title,url,repository --limit <1-100>`: a READ of the open pull requests that mention a ticket
 * key (the host rides in GH_HOST, which `gh search` reads; it has no --hostname). The key is an upper-case ticket key, never an option or a free
 * query, so the search cannot be turned into anything else.
 */
function searchRefusal(args: string[]): string | undefined {
  const [, sub, key, stateFlag, state, jsonFlag, fields, limitFlag, limit] = args;
  const ok =
    args.length === 9 &&
    sub === 'prs' &&
    KEY_ARG_RE.test(key ?? '') &&
    stateFlag === '--state' &&
    state === 'open' &&
    jsonFlag === '--json' &&
    fields === 'number,title,url,repository' &&
    limitFlag === '--limit' &&
    /^\d{1,3}$/.test(limit ?? '') &&
    Number(limit) >= 1 &&
    Number(limit) <= 100;
  return ok ? undefined : "'gh search' is allowed only as: prs <TICKET-KEY> --state open --json number,title,url,repository --limit <n>";
}

/** `gh auth token --hostname <host>`: the one `gh auth` shape allowed. */
function authTokenRefusal(args: string[]): string | undefined {
  const [, sub, flag, host] = args;
  // `gh auth status` (read-only: which hosts gh is signed in to), alone or for one host.
  if (sub === 'status' && (args.length === 2 || (args.length === 4 && flag === '--hostname' && HOSTNAME_RE.test(host ?? '') && !(host ?? '').startsWith('-')))) return undefined;
  const ok = args.length === 4 && sub === 'token' && flag === '--hostname' && HOSTNAME_RE.test(host ?? '') && !(host ?? '').startsWith('-');
  return ok ? undefined : `'gh ${args.slice(0, 2).join(' ')}' is not on the live-path allow-list`;
}

/**
 * B3 hardline (Enforce): spend and the remaining budget are NEVER written to GitHub: not a pull request's title or body, not a review, not a comment,
 * not an issue. Every text a `gh` command carries (`--title`, `--body`, `-t`, `-b`, and the `-f`/`-F` fields) is checked here, on the one runner
 * every gh write goes through. Returns why it is refused, or undefined.
 */
export function spendRefusal(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const text = a === '--body' || a === '-b' || a === '--title' || a === '-t' ? args[i + 1] : /^(-f|-F|--field|--raw-field)$/.test(a) ? (args[i + 1] ?? '').replace(/^[^=]*=/, '') : /^--(body|title)=/.test(a) ? a.replace(/^[^=]*=/, '') : undefined;
    const found = text ? spendIn(text) : undefined;
    if (found) return `Not written: the text for GitHub contains spend or budget (${found}). J.O.B.S never puts what it spends, or what is left of the budget, into a pull request, a review or a comment. Take it out and try again.`;
  }
  return undefined;
}

/** The fields research reads of a GitHub Actions run (`gh run view --json`). Nothing else is allowed as a field list. */
export const RUN_VIEW_FIELDS = 'name,displayTitle,workflowName,conclusion,status,event,headBranch,headSha,createdAt,url,jobs';
const RUN_ID_RE = /^[1-9]\d{0,15}$/;
const repoArg = (value: string | undefined): boolean => {
  if (!value || value.startsWith('-')) return false;
  try {
    normalizeRepo(value);
    return true;
  } catch {
    return false;
  }
};

/**
 * Research reads a failed run, READ-ONLY, in three
 * exact shapes: `gh run view <run> --repo [host/]o/r --json <the fields>`, `gh run view <run> --repo [host/]o/r --log-failed` and
 * `gh run view --job <job> --repo [host/]o/r --log-failed`. Nothing that reruns, cancels, deletes or downloads.
 */
function runViewRefusal(args: string[]): string | undefined {
  const [a, b, c, d, e, f, g] = args;
  const ok =
    a === 'run' &&
    b === 'view' &&
    args.length <= 7 &&
    ((RUN_ID_RE.test(c ?? '') && d === '--repo' && repoArg(e) && ((f === '--json' && g === RUN_VIEW_FIELDS) || (f === '--log-failed' && g === undefined))) ||
      (c === '--job' && RUN_ID_RE.test(d ?? '') && e === '--repo' && repoArg(f) && g === '--log-failed'));
  return ok ? undefined : "'gh run' is allowed only to read a run: view <run> --repo [host/]o/r --json <the research fields> | --log-failed, or view --job <job> --repo [host/]o/r --log-failed";
}

/** Returns why a command line is refused, or `undefined` when it is allowed. */
export function refusalFor(command: string, args: string[], click?: AnyClick): string | undefined {
  if (command === 'git') {
    return gitRefusal(args);
  }
  if (command !== 'gh') {
    return `command '${command}' is not on the live-path allow-list (only 'gh' and 'git' are)`;
  }
  const spend = spendRefusal(args);
  if (spend) return spend;
  if (args[0] === 'api') {
    if (isUpdateBranchApi(args)) return updateClickRefusal(click, /pulls\/(\d+)\//.exec(args[5] ?? '')?.[1] ?? '', `${args[4]}/${/^repos\/([\w.-]+\/[\w.-]+)\//.exec(args[5] ?? '')?.[1] ?? ''}`);
    return args.includes('merge') ? 'merging through gh api is never allowed (only the Merge button gh pr merge)' : ghApiRefusal(args, click);
  }
  if (args[0] === 'pr' && args[1] === 'review') {
    return reviewRefusal(args);
  }
  if (args[0] === 'pr' && args[1] === 'merge') return mergeRefusal(args, click);
  if (args[0] === 'pr' && args[1] === 'ready') return readyRefusal(args);
  if (args[0] === 'pr' && args[1] === 'update-branch') return updateBranchRefusal(args, click);
  if (args[0] === 'search') return searchRefusal(args);
  if (args[0] === 'run') return runViewRefusal(args);
  // The credential fallback of the GitHub client: `gh auth token --hostname <host>` (prints a token; changes nothing).
  if (args[0] === 'auth') return authTokenRefusal(args);
  const allowed = GH_PREFIXES.some((prefix) => prefix.every((word, i) => args[i] === word));
  if (!allowed) {
    return `'gh ${args.slice(0, 2).join(' ')}' is not on the live-path allow-list`;
  }
  if (args.includes('merge')) {
    return 'merging is allowed only as the command behind the Merge button';
  }
  if (args[0] === 'pr' && args[1] === 'create') return prCreateRefusal(args);
  // An issue is created from J.O.B.S's own arguments too: never through a browser form.
  if (args[0] === 'issue' && args[1] === 'create' && (args.includes('--web') || args.includes('-w'))) return "'gh issue create --web' is not allowed: J.O.B.S creates an issue from its own arguments";
  return undefined;
}

export class GuardedRunner implements CommandRunner {
  /** `click`: the person's Merge click. Only the cockpit makes a runner with one; every other runner refuses a merge. */
  constructor(
    private readonly inner: CommandRunner,
    private readonly click?: AnyClick,
  ) {}

  async run(
    command: string,
    args: string[],
    opts?: { env?: Record<string, string>; cwd?: string },
  ): Promise<CommandResult> {
    const refusal = refusalFor(command, args, this.click);
    if (refusal) {
      throw new Error(`refused: ${refusal}`);
    }
    return this.inner.run(command, args, opts);
  }
}

/** `[HOST/]owner/name` (gh's own `--repo` form), parsed by the one shared function; never an option-looking string.
 * Accepts every remote shape (https, scp-style, ssh://) and returns the normalised argument. */
export function assertRepo(repo: string): string {
  return normalizeRepo(repo);
}

/** A branch name safe to pass as a positional argument. */
export function assertBranch(branch: string): string {
  if (!plainRef(branch)) {
    throw new Error(`refused: '${branch}' is not a plain branch name`);
  }
  return branch;
}

// ---------------------------------------------------------------------------------------------------------------- research

/** The one `--format` research reads commits with: sha, author, date, subject, body, then a record end. Nothing else is allowed as a format. */
export const RESEARCH_LOG_FORMAT = '--format=%H%x1f%an%x1f%aI%x1f%s%x1f%b%x1e';
// Paths are single argv entries (no shell), so any name git or the file system accepts is fine: what is refused is a control character, a `..`
// segment and a leading dash.
const NO_DOTDOT = String.raw`(?!(?:.*[\\/])?\.\.(?:[\\/]|$))`;
/** A file inside the checkout: not absolute, not on a drive, not a `:(magic)` pathspec. */
const REPO_PATH = String.raw`(?![-:\\/])(?![A-Za-z]:)${NO_DOTDOT}[^\x00-\x1f\x7f]{1,1024}`;
const SAFE_PATH_RE = new RegExp(`^${REPO_PATH}$`);
/** A folder git is asked to create (a clone or a detached worktree): may be absolute, with a drive letter and backslashes. */
const SAFE_DEST_RE = new RegExp(String.raw`^(?!-)${NO_DOTDOT}[^\x00-\x1f\x7f]{1,1024}$`);
const SHOW_RE = new RegExp(`^[0-9a-f]{7,40}:${REPO_PATH}$`);
const GREP_PATTERN_RE = /^(?!-)[A-Za-z0-9_ .:/\[\]()|?*+-]{2,120}$/;
const SAFE_URL_RE = /^(?!-)(?!.*::)[^\r\n\0]{3,500}$/;
const HEAD_RANGE_RE = new RegExp(String.raw`^-L\d{1,6},\d{1,6}:${REPO_PATH}$`);

/**
 * S5a: the READ-ONLY git and gh shapes the PO research engine uses on its own temporary worktree or clone. It is deliberately NOT a
 * superset of `refusalFor`: research may fetch, clone (blobless), add and remove its own detached worktree, and read history; it can never
 * commit, push, switch, merge, reset, check out or force anything. `-c`/`-C` and other global options are refused first.
 */
export function researchRefusalFor(command: string, args: string[]): string | undefined {
  if (command === 'gh') return researchGhRefusal(args);
  if (command !== 'git') return `command '${command}' is not on the research allow-list (only 'git' and 'gh' are)`;
  const globals = gitGlobalOptionRefusal(args);
  if (globals) return globals;
  const [a, b, c, d, e, f, g, h] = args;
  const n = args.length;
  const sha = (v: string | undefined): boolean => /^[0-9a-f]{7,40}$/.test(v ?? '');
  const originRef = (v: string | undefined): boolean => (v ?? '').startsWith('origin/') && plainRef((v ?? '').slice(7));
  const count = (v: string | undefined): boolean => /^\d{1,2}$/.test(v ?? '');
  const shapes: boolean[] = [
    // Getting the code: never in the person's checkout.
    n === 2 && a === 'fetch' && b === 'origin',
    n === 3 && a === 'fetch' && b === 'origin' && plainRef(c),
    n === 8 && a === 'clone' && b === '--filter=blob:none' && c === '--single-branch' && d === '--branch' && plainRef(e) && f === '--' && SAFE_URL_RE.test(g ?? '') && SAFE_DEST_RE.test(h ?? ''),
    n === 3 && a === 'symbolic-ref' && b === '-q' && c === 'refs/remotes/origin/HEAD',
    n === 5 && a === 'worktree' && b === 'add' && c === '--detach' && SAFE_DEST_RE.test(d ?? '') && originRef(e),
    n === 3 && a === 'worktree' && b === 'remove' && SAFE_DEST_RE.test(c ?? ''),
    n === 2 && a === 'worktree' && b === 'prune',
    n === 4 && a === 'rev-parse' && b === '--verify' && c === '--quiet' && (d === 'HEAD' || originRef(d)),
    n === 3 && a === 'remote' && b === 'get-url' && c === 'origin',
    // Reading it.
    n === 7 && a === 'grep' && b === '-n' && c === '-I' && d === '-i' && (e === '-F' || e === '-E') && f === '-e' && GREP_PATTERN_RE.test(g ?? ''),
    n === 8 && a === 'grep' && b === '-n' && c === '-I' && d === '-i' && e === '-w' && f === '-F' && g === '-e' && GREP_PATTERN_RE.test(h ?? ''),
    n === 2 && a === 'ls-files' && b === '-z',
    n === 2 && a === 'show' && SHOW_RE.test(b ?? ''),
    n === 3 && a === 'cat-file' && b === '-e' && /^[0-9a-f]{7,40}\^\{commit\}$/.test(c ?? ''),
    n === 7 && a === 'log' && b === '--follow' && c === '-n' && count(d) && e === RESEARCH_LOG_FORMAT && f === '--' && SAFE_PATH_RE.test(g ?? ''),
    n === 6 && a === 'log' && b === '-s' && c === RESEARCH_LOG_FORMAT && d === '-n' && count(e) && HEAD_RANGE_RE.test(f ?? ''),
    n === 4 && a === 'log' && b === '-1' && c === RESEARCH_LOG_FORMAT && sha(d),
    n === 6 && a === 'blame' && b === '--porcelain' && c === '-L' && /^\d{1,6},\d{1,6}$/.test(d ?? '') && e === '--' && SAFE_PATH_RE.test(f ?? ''),
  ];
  return shapes.some(Boolean) ? undefined : `'git ${args.slice(0, 2).join(' ')}' is not on the research allow-list (read-only: nothing is committed, pushed, switched, merged or reset)`;
}

function researchGhRefusal(args: string[]): string | undefined {
  // gh pr list --search <40-hex sha> --state merged --json number,title,headRefName,url --limit <1-10> [--repo [HOST/]o/r]
  const [a, b, c, d, e, f, g, h, i, j, k, l] = args;
  const base = a === 'pr' && b === 'list' && c === '--search' && SHA_RE.test(d ?? '') && e === '--state' && f === 'merged' && g === '--json' && h === 'number,title,headRefName,url' && i === '--limit' && /^([1-9]|10)$/.test(j ?? '');
  const ok = base && (args.length === 10 || (args.length === 12 && k === '--repo' && parseRepoRef(l ?? '') !== undefined));
  return ok ? undefined : "'gh' is allowed in research only as: pr list --search <sha> --state merged --json number,title,headRefName,url --limit <1-10> [--repo [HOST/]o/r]";
}
