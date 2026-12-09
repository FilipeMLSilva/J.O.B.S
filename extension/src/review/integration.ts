//

import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CheckoutReader, diffPaths } from './checkout.js';
import { hardlines } from '../hardlines/index.js';
import type { PrOwnership } from './prSession.js';
import { tailOf, type ChecksRunResult, type RepoCommands } from '../devagent/pipeline/checks.js';
import { withRepoLock, type InstallResult } from '../devagent/pipeline/worktree.js';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface IntegrationPorts {
  /** git in `cwd`, through `reviewGitRefusal` (the exact shapes below, nothing else). */
  git(cwd: string, args: string[]): Promise<GitResult>;
  /** The local checkout of `owner/name` (any host), or undefined when there is none on this machine. */
  checkoutOf(repo: string): Promise<string | undefined>;
  /** The folder temporary worktrees go in (the system temp folder). */
  tmpRoot(): string;
  /** The repository's install for a new worktree (the lockfile's, or the repo profile's). */
  install(root: string): Promise<InstallResult>;
  /** The repository's configured commands (`jobs.checks.repos`, the repo profile). */
  commands(repo: string, root: string): Promise<RepoCommands>;
  /** Runs exactly those commands in `root`. */
  runChecks(cmds: RepoCommands, root: string): Promise<ChecksRunResult>;
  readerFor(root: string): CheckoutReader;
  /** Removes a folder J.O.B.S made (a worktree git could not remove). */
  removeDir(path: string): Promise<void>;
  trace(line: string): void;
  random?: () => string;
}

export interface ReviewPr {
  /** `[host/]owner/name` */
  repo: string;
  number: number;
  /** The head commit when the listing knows it; else what `refs/pull/<n>/head` points at. */
  headSha?: string;
  diff: string;
}

export interface Worktree {
  path: string;
  sha: string;
  dispose(): Promise<void>;
}

const SHA_RE = /^[0-9a-f]{40}$/;
export const WORKTREE_PREFIX = 'jobs-review-';

const slugOf = (repo: string): string =>
  repo
    .split('/')
    .slice(-2)
    .join('-')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .slice(0, 60);

/** `owner/name` of `[host/]owner/name`. */
export const ownerName = (repo: string): string => repo.split('/').slice(-2).join('/');

/**
 * The exact git shapes an integration review may run, and nothing else: fetch the pull request's head, read the fetched commit, add a
 * DETACHED worktree at it under a `jobs-review-` folder of the temp root, and remove (forced: checks leave build output) only such a
 * folder. No checkout, switch, reset, merge or push; the person's working copy and branches are never touched.
 */
export function reviewGitRefusal(args: readonly string[], tmpRoot: string): string | undefined {
  const [a, b, c, d, e] = args;
  const ours = (p: string | undefined): boolean =>
    typeof p === 'string' && !p.startsWith('-') && !/[\0\r\n]/.test(p) && p.startsWith(join(tmpRoot, WORKTREE_PREFIX)) && !p.slice(tmpRoot.length).includes('..');
  const ok =
    (args.length === 3 && a === 'fetch' && b === 'origin' && /^refs\/pull\/\d+\/head$/.test(c ?? '')) ||
    (args.length === 2 && a === 'rev-parse' && b === 'FETCH_HEAD') ||
    (args.length === 5 && a === 'worktree' && b === 'add' && c === '--detach' && ours(d) && SHA_RE.test(e ?? '')) ||
    (args.length === 4 && a === 'worktree' && b === 'remove' && c === '--force' && ours(d)) ||
    (args.length === 2 && a === 'worktree' && b === 'prune');
  return ok ? undefined : `git ${args.slice(0, 2).join(' ')} is not one of the integration review's git commands`;
}

/** Checks out the pull request's head in a new temporary worktree of its local checkout. */
export async function prepareWorktree(p: IntegrationPorts, pr: ReviewPr): Promise<{ ok: true; worktree: Worktree } | { ok: false; reason: string }> {
  const name = ownerName(pr.repo);
  const checkout = await p.checkoutOf(name).catch(() => undefined);
  if (!checkout) return { ok: false, reason: `there is no local checkout of ${name} on this machine to fetch the pull request into` };
  const git = async (args: string[]): Promise<GitResult> => {
    const why = reviewGitRefusal(args, p.tmpRoot());
    if (why) throw new Error(why);
    return p.git(checkout, args);
  };
  // Reviews (and pipeline runs) side by side share this checkout's `.git`: its FETCH_HEAD (another review's fetch in between would hand this
  // one the other pull request's head), its config and its worktree list. The fetch and its read, the add and the removal go one at a time per
  // repository (the pipeline's own lock, devagent/pipeline/worktree.ts); the checks and the model calls do not wait.
  const fetchedHead = await withRepoLock(checkout, async (): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> => {
    const fetched = await git(['fetch', 'origin', `refs/pull/${pr.number}/head`]);
    if (fetched.code !== 0) return { ok: false, reason: `git fetch of ${name}#${pr.number} failed: ${fetched.stderr.trim().slice(0, 200)}` };
    if (pr.headSha && SHA_RE.test(pr.headSha)) return { ok: true, sha: pr.headSha };
    const head = await git(['rev-parse', 'FETCH_HEAD']);
    const read = head.stdout.trim();
    if (head.code !== 0 || !SHA_RE.test(read)) return { ok: false, reason: `the head of ${name}#${pr.number} could not be read after the fetch` };
    return { ok: true, sha: read };
  });
  if (!fetchedHead.ok) return fetchedHead;
  const sha = fetchedHead.sha;
  const path = join(p.tmpRoot(), `${WORKTREE_PREFIX}${slugOf(pr.repo)}-${pr.number}-${sha.slice(0, 7)}-${(p.random ?? (() => Math.random().toString(36).slice(2, 8)))()}`);
  const added = await withRepoLock(checkout, () => git(['worktree', 'add', '--detach', path, sha]));
  if (added.code !== 0) return { ok: false, reason: `the worktree of ${name}#${pr.number} could not be made: ${added.stderr.trim().slice(0, 200)}` };
  // Who owns this copy, for the cleanup of another window (devagent/pipeline/cleanup.ts `reviewInUseElsewhere`)
  await writeFile(`${path}.owner`, String(process.pid), 'utf8').catch(() => undefined);
  p.trace(`[jobs-review] ${name}#${pr.number}: the head ${sha.slice(0, 7)} is checked out in a temporary worktree`);
  let gone = false;
  return {
    ok: true,
    worktree: {
      path,
      sha,
      dispose: async () => {
        if (gone) return;
        gone = true;
        await withRepoLock(checkout, async () => {
          const removed = await git(['worktree', 'remove', '--force', path]).catch(() => ({ code: 1, stdout: '', stderr: '' }));
          if (removed.code !== 0) await p.removeDir(path).catch(() => undefined);
          await git(['worktree', 'prune']).catch(() => undefined);
        });
        await rm(`${path}.owner`, { force: true }).catch(() => undefined);
        p.trace(`[jobs-review] ${name}#${pr.number}: the temporary worktree was removed`);
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------- what changed

const DECLS: readonly RegExp[] = [
  /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/,
  /\b(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /\bclass\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:public|private|protected|internal|static|override|suspend|open|final|\s)*(?:fun|def)\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/,
  /^\s*(?:public|protected|private|static|final|abstract|synchronized|\s)+[\w<>[\],.?\s]+\s+([A-Za-z_][\w]*)\s*\([^;]*$/,
];
const ROUTE = /['"`](\/(?:api|v\d+|graphql)[A-Za-z0-9/_{}:.-]*)['"`]/g;
const NOISE = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'function', 'constructor', 'render', 'main', 'test', 'it', 'describe', 'get', 'set', 'map', 'run', 'init', 'toString', 'equals', 'hashCode']);

/** What the diff changes that others may call: declared names (added or removed lines, and the hunk headers' enclosing functions) and API routes. */
export function changedSymbols(diff: string): { names: string[]; routes: string[] } {
  const names = new Set<string>();
  const routes = new Set<string>();
  for (const line of diff.split(/\r?\n/)) {
    const hunk = /^@@[^@]*@@\s*(.*)$/.exec(line);
    const text = hunk ? hunk[1]! : /^[+-](?![+-]{2} )/.test(line) ? line.slice(1) : undefined;
    if (text === undefined) continue;
    for (const re of DECLS) {
      const m = re.exec(text);
      if (m && m[1] && m[1].length > 2 && !NOISE.has(m[1])) names.add(m[1]);
    }
    if (!hunk) for (const m of text.matchAll(ROUTE)) routes.add(m[1]!);
  }
  return { names: [...names].slice(0, 25), routes: [...routes].slice(0, 15) };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The usages of `names` and `routes` in a worktree, grouped by what they use; the lines inside the pull request's own changed files are marked. */
export async function usagesIn(reader: CheckoutReader, sym: { names: string[]; routes: string[] }, changed: ReadonlySet<string>): Promise<string> {
  const parts: string[] = [];
  if (sym.names.length > 0) {
    // One walk, one budget PER NAME: a common name that fills its 100 hits cannot starve a rare one.
    const perName = await reader.grepEach(sym.names.map((n) => `\\b${escapeRe(n)}\\b`));
    for (const [i, name] of sym.names.entries()) {
      const mine = perName[i]!;
      if (mine.length === 0) {
        parts.push(`${name}: no other usage found`);
        continue;
      }
      parts.push(`${name}:\n${mine.map((h) => `  ${changed.has(h.slice(0, h.indexOf(':'))) ? '(changed file) ' : ''}${h}`).join('\n')}`);
    }
  }
  for (const route of sym.routes) {
    const hits = await reader.grep(escapeRe(route.replace(/\{[^}]*\}|:[A-Za-z_]+/g, '')));
    parts.push(hits.length ? `${route}:\n${hits.map((h) => `  ${h}`).join('\n')}` : `${route}: no other usage found`);
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------- the review

export interface IntegrationEvidence {
  /** The checkout root and the changed files as they are in the pull request (the draft's CHECKOUT section). */
  checkoutRoots: string[];
  checkoutFiles: { path: string; content: string }[];
  /** `(title, text)` sections for the draft's INTEGRATION section. */
  integration: { title: string; text: string }[];
  /** One line for the review's progress and the trace. */
  summary: string;
  /** The outcome of the repository's configured checks, when they ran (a failing one is a blocking finding of the in-depth review). */
  checks?: { ok: boolean; label?: string; detail?: string };
  /** Whose pull request it is (hardline no-foreign-code-exec); absent when the caller did not say. */
  ownership?: PrOwnership;
  /** GitHub CI's results for the head, as text (what a foreign pull request is judged on instead of running its checks). */
  ciText?: string;
  /** The pull request's worktree, left in place for the read-only review session. The caller disposes it. */
  kept?: { root: string; sha: string; reader: CheckoutReader; dispose(): Promise<void>; /** The configured checks, run on request (the rule that decides who may ask is review/prSession.ts). */ runChecks?: () => Promise<ChecksRunResult> };
}

export interface IntegrationOptions {
  /** Without it, the legacy behaviour (checks always run): the editor wiring always gives it, and gives 'foreign' when it cannot show otherwise. */
  ownership?: PrOwnership;
  /** GitHub CI's results for the head. */
  ci?: { state: string; checks: { name: string; conclusion: string | null }[] };
  /** Leave the main pull request's worktree in place (IntegrationEvidence.kept). */
  keep?: boolean;
}

/**
 * Checks out `main` and every sibling, gathers the evidence, and removes every worktree before it returns. A pull request that cannot be
 * checked out is said so in the evidence (the draft then knows it only had the diff for it); it never fails the review.
 */
export async function integrationEvidence(p: IntegrationPorts, main: ReviewPr, siblings: readonly ReviewPr[] = [], opts: IntegrationOptions = {}): Promise<IntegrationEvidence> {
  const out: IntegrationEvidence = { checkoutRoots: [], checkoutFiles: [], integration: [], summary: '', ...(opts.ownership ? { ownership: opts.ownership } : {}) };
  const made: Worktree[] = [];
  const said: string[] = [];
  try {
    const first = await prepareWorktree(p, main);
    if (!first.ok) {
      out.integration.push({ title: 'Not checked out', text: `${ownerName(main.repo)}#${main.number}: ${first.reason}. Only the diff was reviewed.` });
      out.summary = `not checked out (${first.reason})`;
      return out;
    }
    made.push(first.worktree);
    const root = first.worktree.path;
    const reader = p.readerFor(root);
    const changed = new Set(diffPaths(main.diff));
    // The ONE review input builder (review/input.ts), the same one Self mode uses: the full changed files, the callers and usages (outside the
    // diff too), the callees through the call graph, and the tests touching them.
    // Loaded here, not at the top: input.ts imports this file, and a static import back would be a require cycle (node 24 refuses it).
    const { buildReviewInput } = await import('./input.js');
    const built = await buildReviewInput({ key: '', diff: main.diff, files: [...changed], roots: [{ reader }], criteria: [] });
    out.checkoutRoots = [`${ownerName(main.repo)} at ${first.worktree.sha.slice(0, 7)} (the pull request's head, a temporary worktree)`];
    out.checkoutFiles = built.sources;
    const sym = changedSymbols(main.diff);
    for (const g of built.graph) out.integration.push({ title: g.title.startsWith('Callers and usages') ? `Callers and usages in ${ownerName(main.repo)} of what the pull request changes` : g.title, text: g.text });
    said.push(`${changed.size} file(s), ${sym.names.length + sym.routes.length} changed symbol(s)`);
    // HARDLINE no-foreign-code-exec: a pull request that is not the person's or J.O.B.S's has its code read here, never run: no install (its scripts) and no
    // checks. GitHub CI's results stand in. (With the rule on Warn, the amber line is traced and they run anyway.)
    const foreign = opts.ownership === 'foreign';
    const ciText = opts.ci ? [`state: ${opts.ci.state || 'none reported'}`, ...opts.ci.checks.map((c) => `${c.name}: ${c.conclusion ?? 'PENDING'}`)].join('\n') : '';
    if (opts.ci) out.ciText = ciText;
    const skipRun = foreign && hardlines.check('no-foreign-code-exec', `${ownerName(main.repo)}#${main.number}: its install and checks would run another person's code here`) === 'refuse';
    if (skipRun) {
      const failing = opts.ci?.checks.filter((c) => /^(FAILURE|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED|STARTUP_FAILURE)$/i.test(c.conclusion ?? '')) ?? [];
      out.integration.push({ title: 'Checks (GitHub CI: this pull request is not yours, so its code is not run here)', text: opts.ci ? ciText : 'GitHub CI results were not available, and the checks are not run on a pull request that is not yours or J.O.B.S\'s.' });
      if (failing.length > 0) out.checks = { ok: false, label: failing.map((c) => c.name).join(', '), detail: failing.map((c) => `${c.name}: ${c.conclusion}`).join('; ') };
      else if (opts.ci && opts.ci.state === 'SUCCESS') out.checks = { ok: true };
      said.push(`not run (not your pull request); GitHub CI: ${opts.ci?.state || 'not read'}`);
    }
    // The repository's configured checks, after the install.
    const installed = skipRun ? ({ ok: true } as InstallResult) : await p.install(root).catch((err: unknown): InstallResult => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
    if (skipRun) {
      // nothing to run
    } else if (!installed.ok) {
      out.integration.push({ title: 'Checks', text: `The install in the worktree failed, so the checks did not run:\n${tailOf(installed.reason, 1500)}` });
      said.push('install failed');
    } else {
      const cmds = await p.commands(main.repo, root);
      const run = await p.runChecks(cmds, root);
      out.integration.push({ title: run.ok ? 'Checks: passed' : 'Checks: FAILED', text: run.ok ? run.text : `${run.failure?.detail ?? run.text}${run.summary.length ? `\nPassed before it: ${run.summary.join('; ')}` : ''}` });
      out.checks = run.ok ? { ok: true } : { ok: false, ...(run.failure?.label ? { label: run.failure.label } : {}), detail: tailOf(run.failure?.detail ?? run.text, 600) };
      said.push(run.ok ? `checks passed (${run.ran.length})` : `checks failed (${run.failure?.label ?? 'a check'})`);
    }
    // Sibling pull requests of the ticket (other repositories): checked out, and the usages across them, both ways.
    for (const sib of siblings) {
      const s = await prepareWorktree(p, sib);
      if (!s.ok) {
        out.integration.push({ title: `Sibling pull request ${ownerName(sib.repo)}#${sib.number}`, text: `Not checked out: ${s.reason}.` });
        continue;
      }
      made.push(s.worktree);
      const sibReader = p.readerFor(s.worktree.path);
      const sibSym = changedSymbols(sib.diff);
      const theirUse = sym.names.length + sym.routes.length ? await usagesIn(sibReader, sym, new Set(diffPaths(sib.diff))) : '';
      const ourUse = sibSym.names.length + sibSym.routes.length ? await usagesIn(reader, sibSym, changed) : '';
      out.integration.push({
        title: `Sibling pull request ${ownerName(sib.repo)}#${sib.number} (at ${s.worktree.sha.slice(0, 7)})`,
        text: [
          theirUse ? `Where ${ownerName(sib.repo)} uses what this pull request changes:\n${theirUse}` : '',
          ourUse ? `Where ${ownerName(main.repo)} uses what ${ownerName(sib.repo)}#${sib.number} changes:\n${ourUse}` : '',
        ]
          .filter(Boolean)
          .join('\n\n') || 'No shared names or routes between the two changes.',
      });
    }
    if (siblings.length) said.push(`${siblings.length} sibling pull request(s)`);
    out.summary = said.join(', ');
    if (opts.keep) {
      const keptTree = made.shift()!; // the main pull request's worktree is the first one made: it stays; the siblings are removed below
      out.kept = {
        root: keptTree.path,
        sha: keptTree.sha,
        reader,
        dispose: () => keptTree.dispose(),
        runChecks: async () => p.runChecks(await p.commands(main.repo, keptTree.path), keptTree.path),
      };
    }
    return out;
  } finally {
    for (const w of made.reverse()) await w.dispose().catch(() => undefined);
  }
}
