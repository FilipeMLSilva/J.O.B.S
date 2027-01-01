//

import { promises as fsp } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resetWorktree, tidyTicketGit, type GitRunner } from '../../cockpit/letGoGit.js';
import { rewindPlan, type RewindStep } from '../../cockpit/rewind.js';
import { planInstructionsRefusal } from './plan.js';
import type { GateRegistry } from './gates.js';
import type { Checkout } from './repoDeduce.js';
import { matchCheckouts, reposNamedIn } from './repoPick.js';
import type { RunMemory } from './runMemory.js';
import type { PipelineRunInput } from './session.js';
import { SetupState } from './setup.js';
import { namesTicket } from './takeover.js';
import { samePathIn } from './worktree.js';
import { clearItemStop } from '../../control/itemStops.js';
import { stopRun } from './runStop.js';

const lines = (t: string): string[] => t.split('\n').map((l) => l.trim()).filter(Boolean);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The main checkout a worktree (or a checkout) belongs to, from git; undefined when it is not a git folder (or is gone). */
export async function checkoutOf(git: GitRunner, path: string): Promise<string | undefined> {
  if (!(await fsp.stat(path).then((s) => s.isDirectory()).catch(() => false))) return undefined;
  const r = await git.run('git', ['rev-parse', '--git-common-dir'], { cwd: path });
  const dir = r.code === 0 ? r.stdout.trim() : '';
  return dir ? dirname(resolve(path, dir)) : undefined;
}

async function baseRef(git: GitRunner, dir: string): Promise<string | undefined> {
  const head = await git.run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: dir });
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim();
  for (const b of ['origin/main', 'origin/master', 'main', 'master']) {
    if ((await git.run('git', ['rev-parse', '--verify', '--quiet', b], { cwd: dir })).code === 0) return b;
  }
  return undefined;
}

// ---- the repositories the run works in

export interface RetargetInput {
  key: string;
  storagePath: string;
  /** The checkouts the repo pick chose for this run, the primary first. */
  chosen: readonly { path: string; name: string }[];
  /** The slot the session records a checkout under (`this repo` for a single repo, its name in a multi-repo run). */
  slotOf: (c: { path: string; name: string }) => string;
  git: GitRunner;
  trace: (line: string) => void;
}

/**
 * After the repo pick: every worktree the ticket's setup state records is checked against the chosen checkouts. One of another repository is no longer the
 * run's: it is forgotten here, and its branch and worktree are tidied only when they hold no work of their own (no commits, not pushed, nothing
 * uncommitted: `tidyTicketGit`); anything else is kept and said. One of a chosen checkout recorded under another slot (adopted work, a single repo becoming
 * one of several) moves to the slot the session uses. Returns the lines it said. Never throws.
 */
export async function retargetSetup(i: RetargetInput): Promise<string[]> {
  const said: string[] = [];
  try {
    const state = new SetupState(i.storagePath, i.key);
    const recorded = await state.readAll();
    const moves: { from: string; to: string }[] = [];
    for (const [slot, wt] of Object.entries(recorded.worktrees)) {
      const origin = await checkoutOf(i.git, wt);
      if (!origin) continue; // gone, or not a repository: the worktree setup says so when the run gets there
      const mine = i.chosen.find((c) => samePathIn(c.path, origin));
      if (mine) {
        const to = i.slotOf(mine);
        if (to !== slot) moves.push({ from: slot, to });
        continue;
      }
      const tidied = await tidyTicketGit(i.git, i.key, [origin]).catch(() => ({ removed: [] as string[], kept: [`its branch and worktree in ${basename(origin)} (they could not be read)`] }));
      await state.forget(slot);
      if (await checkoutOf(i.git, wt)) await state.leave(wt); // kept with its work: not offered for adoption at every run start
      const line = `${i.key.toUpperCase()} no longer works in ${basename(origin)} (now ${i.chosen.map((c) => c.name).join(', ')})${tidied.removed.length ? `; removed, empty: ${tidied.removed.join(', ')}` : ''}${tidied.kept.length ? `; kept, with work of its own: ${tidied.kept.join(', ')}` : ''}`;
      said.push(line);
      i.trace(`[jobs-devagent] setup: ${line}`);
    }
    for (const m of moves) {
      const now = await state.readAll();
      if (now.worktrees[m.to] !== undefined && !samePathIn(now.worktrees[m.to]!, recorded.worktrees[m.from]!)) continue; // the slot already holds another worktree
      await state.move(m.from, m.to);
    }
  } catch (err) {
    i.trace(`[jobs-devagent] setup warning: the run's recorded worktrees could not be checked (${err instanceof Error ? err.message : String(err)})`);
  }
  return said;
}

/** The main checkouts the ticket's recorded worktrees belong to (where the run works now). */
export async function runCheckouts(git: GitRunner, storagePath: string, key: string): Promise<string[]> {
  const out: string[] = [];
  for (const wt of Object.values((await new SetupState(storagePath, key).readAll()).worktrees)) {
    const c = await checkoutOf(git, wt);
    if (c && !out.some((x) => samePathIn(x, c))) out.push(c);
  }
  return out;
}

// ---- where the ticket's work is, from git

export interface TicketWork {
  /** The checkout's name (`owner/name`, else its folder). */
  repo: string;
  /** The main checkout. */
  checkout: string;
  /** Where the work is: a worktree, or the checkout itself. */
  path: string;
  branch: string;
  inWorktree: boolean;
  uncommitted: string[];
  /** Commits beyond the base branch. */
  ahead: number;
  base?: string;
  /** Every file the branch changed against its base, the uncommitted ones included. */
  files: string[];
  /** The branch is on origin (as far as this clone knows), and how many of its commits are not. */
  onOrigin: boolean;
  unpushed: number;
}

/** "2 files changed, 1 local commit in acme/app (worktree …, branch …, not pushed)". */
export function workLine(w: TicketWork): string {
  const commits = w.ahead > 0 ? `, ${plural(w.ahead, 'local commit')}` : '';
  const pushed = w.ahead === 0 ? '' : !w.onOrigin ? ', not pushed' : w.unpushed > 0 ? `, ${w.unpushed} not pushed` : ', pushed';
  const dirty = w.uncommitted.length ? `, ${plural(w.uncommitted.length, 'file')} uncommitted` : '';
  return `${plural(w.files.length, 'file')} changed${commits} in ${w.repo} (${w.inWorktree ? `worktree ${w.path}` : `your folder ${w.path}`}, branch ${w.branch}${dirty}${pushed})`;
}

async function workAt(git: GitRunner, repo: string, checkout: string, path: string, branch: string): Promise<TicketWork> {
  const status = await git.run('git', ['status', '--porcelain', '-uall'], { cwd: path });
  const uncommitted = lines(status.stdout).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()!);
  const base = await baseRef(git, path);
  const aheadOut = base ? await git.run('git', ['rev-list', '--count', `${base}..HEAD`], { cwd: path }) : undefined;
  const ahead = aheadOut?.code === 0 ? Number(aheadOut.stdout.trim()) || 0 : 0;
  const committed = base && ahead > 0 ? lines((await git.run('git', ['diff', '--name-only', `${base}...HEAD`], { cwd: path })).stdout) : [];
  const onOrigin = (await git.run('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: path })).code === 0;
  const unpushedOut = onOrigin ? await git.run('git', ['rev-list', '--count', `origin/${branch}..HEAD`], { cwd: path }) : undefined;
  const unpushed = onOrigin ? Number(unpushedOut?.stdout.trim()) || 0 : ahead;
  return { repo, checkout, path, branch, inWorktree: !samePathIn(path, checkout), uncommitted, ahead, ...(base ? { base } : {}), files: [...new Set([...committed, ...uncommitted])].sort(), onOrigin, unpushed };
}

/**
 * Every place the ticket's work sits in: each worktree (or the checkout itself) of the given checkouts whose branch names the ticket, plus the worktree
 * the caller names. Places with a change (uncommitted files or local commits) come first, the named worktree before the others. Read only; never throws.
 */
export async function detectTicketWork(git: GitRunner, key: string, checkouts: readonly { path: string; name: string }[], opts: { worktree?: string } = {}): Promise<TicketWork[]> {
  const out: TicketWork[] = [];
  const seen = (p: string): boolean => out.some((w) => samePathIn(w.path, p));
  const named = opts.worktree?.trim();
  if (named) {
    const checkout = await checkoutOf(git, named);
    const head = checkout ? (await git.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: named })).stdout.trim() : '';
    if (checkout && head && head !== 'HEAD') {
      const c = checkouts.find((x) => samePathIn(x.path, checkout));
      out.push(await workAt(git, c?.name ?? basename(checkout), checkout, named, head));
    }
  }
  for (const c of checkouts) {
    const list = await git.run('git', ['worktree', 'list', '--porcelain'], { cwd: c.path });
    if (list.code !== 0) continue;
    let path: string | undefined;
    for (const l of list.stdout.split('\n')) {
      if (l.startsWith('worktree ')) path = l.slice('worktree '.length).trim();
      else if (l.startsWith('branch refs/heads/') && path) {
        const branch = l.slice('branch refs/heads/'.length).trim();
        if (namesTicket(branch, key) && !seen(path)) out.push(await workAt(git, c.name, c.path, path, branch));
      }
    }
  }
  const has = (w: TicketWork): number => (w.uncommitted.length > 0 || w.ahead > 0 ? 0 : 1);
  const first = (w: TicketWork): number => (named && samePathIn(w.path, named) ? 0 : 1);
  return out.map((w, n) => ({ w, n })).sort((a, b) => has(a.w) - has(b.w) || first(a.w) - first(b.w) || a.n - b.n).map((x) => x.w);
}

// ---- the chat's tools

export interface RedirectDeps {
  storagePath: string;
  git: GitRunner;
  gates: GateRegistry;
  memory: RunMemory;
  /** The local checkouts the repo pick chooses from (repoDiscover.ts). */
  checkouts: () => Promise<Checkout[]>;
  /** Is a run of this ticket working in this window? */
  running: (key: string) => boolean;
  /** Starts the run (the `jobs.devAgent` command) and follows it in the chat: returns its next question, its end, or where it stands. */
  start: (input: PipelineRunInput) => Promise<string>;
  /** After a revise answer: follows the run to its next question. */
  follow: (key: string) => Promise<string>;
  /** One Activity line on the ticket's row (the ledger). */
  note?: (key: string, line: string) => void;
  /** The run's worktree back to where its branch started (cockpit/letGoGit.ts `resetWorktree`). Absent: the real one over `git`. */
  resetWorktree?: (path: string) => Promise<{ said: string }>;
  wait?: (ms: number) => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Waits for the ticket's run to end (its question was closed); false when it is still working after ~60 s. A run still in a step is stopped first (runStop.ts: its commands end now), so the rewind or the sync pre-empts it.
 */
async function ended(key: string, deps: RedirectDeps, why: string): Promise<boolean> {
  if (deps.running(key)) {
    const r = stopRun(key, `replaced: ${why}`, deps.gates);
    deps.note?.(key, `[jobs-devagent] the run was stopped to go on with: ${why}${r.killed ? ` (${r.killed} running command(s) ended)` : ''}`);
  }
  for (let n = 0; n < 240 && deps.running(key); n++) await (deps.wait ?? sleep)(250);
  if (deps.running(key)) return false;
  // the stopped run cleared its own mark when it ended; cleared here too, so the run started next is never born stopped
  clearItemStop(key, 'dev');
  return true;
}

const planFile = (storagePath: string, key: string): string => join(storagePath, `plan-${key.toUpperCase()}.md`);

async function previousPlan(deps: Pick<RedirectDeps, 'memory' | 'storagePath'>, key: string): Promise<string | undefined> {
  const memo = await deps.memory.read(key).catch(() => undefined);
  if (memo?.plan?.trim()) return memo.plan.trim();
  return (await fsp.readFile(planFile(deps.storagePath, key), 'utf8').catch(() => '')).trim() || undefined;
}

export interface RewindRequest {
  key: string;
  to: RewindStep;
  /** The person's words: for the planner (Research, Planning) or the writer (Development). */
  instructions?: string;
  /** The repositories the work belongs in (`owner/name` or a checkout's name); else the ones the instructions name. */
  repos?: readonly string[];
  /** Discard the run's uncommitted code and local commits (Research, Planning, Development only). Default: kept, and said. */
  discard?: boolean;
}

const LABEL: Record<RewindStep, string> = { research: 'Research', planning: 'Planning', development: 'Development', 'self-review': 'Self-Review', validation: 'Validation', tests: 'Tests', checks: 'Checks', docs: 'Documentation' };

/**
 * A step back asked in the chat ("re-plan taking into account acme-app"), through the pipeline. With the plan question open and no other repository, it is
 * that question's revise. Otherwise the stage bar's rewind: every pending question of the ticket is closed ("replaced: ..."), the run that asked it ends, the
 * run memory forgets what the step redoes (the plan it replaces goes to the planner with the person's words), a repository named re-pins the run (its new
 * worktree and branch are made there; the old ones are tidied only when empty, by the host), and the run starts again at that step. Code is discarded only
 * when asked (`discard`); otherwise it is kept and said.
 */
export async function rewindRun(req: RewindRequest, deps: RedirectDeps): Promise<string> {
  const key = req.key.toUpperCase();
  const label = LABEL[req.to];
  const words = req.instructions?.trim() ?? '';
  const tooLong = planInstructionsRefusal(words);
  if (tooLong) return tooLong;
  const candidates = await deps.checkouts().catch(() => [] as Checkout[]);
  let named: Checkout[] = [];
  if (req.repos?.length) {
    const m = matchCheckouts(candidates, req.repos);
    if (m.missing.length) return `Not sent back: ${m.missing.join(', ')} ${m.missing.length === 1 ? 'is' : 'are'} not checked out here. The checkouts J.O.B.S sees: ${candidates.map((c) => c.name).join(', ') || 'none'}.`;
    named = m.found;
  } else if (words) named = reposNamedIn(words, candidates);
  const current = await runCheckouts(deps.git, deps.storagePath, key);
  const moves = named.length > 0 && (named.length !== current.length || named.some((c) => !current.some((p) => samePathIn(p, c.path))));
  const plan = rewindPlan(req.to, label);

  // The plan question is open and the run stays where it is: the plan question's own revise.
  const open = deps.gates.pendingFor(key).find((g) => g.step === 'planning');
  if (req.to === 'planning' && words && open && !moves && !req.discard) {
    const out = deps.gates.answer(open.runId, open.gateId, { action: 'revise', instructions: words }, 'the chat (re-plan)');
    if (out.ok) {
      deps.note?.(key, `[jobs-devagent] replan: sent back to the planner from the chat: ${words.replace(/\s+/g, ' ').slice(0, 200)}`);
      return `Sent the plan back to the planner with the person's words; J.O.B.S writes a new plan and asks the plan question again.\n\n${await deps.follow(key)}`;
    }
  }

  const why = `going back to ${label}${moves ? ` in ${named.map((c) => c.name).join(', ')}` : ''}${words ? ' with your instructions' : ''}`;
  const closed = deps.gates.replace(key, why);
  if (!(await ended(key, deps, why))) return `${key}'s run was told to stop, but it is still finishing a model call, so nothing was changed yet. Call this again in a moment: it goes on as soon as the run has ended.`;
  const said: string[] = [];
  if (closed.length) said.push(`Closed ${plural(closed.length, 'pending question')} (${closed.map((g) => g.step).join(', ')}): replaced`);
  const previous = plan.memo !== 'keep' && words ? await previousPlan(deps, key) : undefined;
  if (plan.memo === 'all') await deps.memory.clear(key).catch(() => undefined);
  if (plan.memo === 'plan') {
    const m = await deps.memory.read(key).catch(() => undefined);
    if (m) await deps.memory.write(key, { ...m, plan: undefined, planAt: undefined, planApproved: false }).catch(() => undefined);
  }
  if (plan.memo !== 'keep') await fsp.rm(planFile(deps.storagePath, key), { force: true }).catch(() => undefined);
  // The generic "Discarded from the run's worktrees" line (the stage bar's hover) is never said here: what was kept or discarded is said per repo below
  said.push(...plan.lines.filter((l) => !/^Discarded\b/.test(l)));
  const state = new SetupState(deps.storagePath, key);
  if (moves) {
    await state.pin(named.map((c) => c.name));
    said.push(`The run works in ${named.map((c) => c.name).join(', ')} from now on (its worktree and branch are made there; the old ones are removed only when empty, otherwise kept and said)`);
  }
  if (plan.discardCode) {
    const { worktrees } = await state.readAll();
    const stays = Object.values(worktrees);
    let told = 0;
    for (const wt of stays) {
      const origin = await checkoutOf(deps.git, wt);
      if (!origin) continue;
      const other = moves && !named.some((c) => samePathIn(c.path, origin)); // another repository's work is never discarded here
      const w = (await detectTicketWork(deps.git, key, candidates, { worktree: wt })).find((x) => samePathIn(x.path, wt));
      const holds = Boolean(w && (w.uncommitted.length || w.ahead));
      if (req.discard && !other) {
        said.push(`Discarded in ${w?.repo ?? basename(origin)}: ${(await (deps.resetWorktree ?? ((p: string) => resetWorktree(deps.git, p)))(wt)).said}`);
        told++;
      } else if (holds) {
        said.push(other ? `Kept, not part of the run any more: ${workLine(w!)}` : `Kept: ${workLine(w!)}. The new ${req.to === 'development' ? 'change' : 'plan\'s Development'} starts from it; ask to discard it to start clean`);
        told++;
      }
    }
    if (told === 0) said.push(req.discard ? "Nothing was discarded: the run's worktrees hold no change" : 'No code was discarded');
  }
  deps.note?.(key, `[jobs-devagent] replan: ${key} sent back to ${label} from the chat${moves ? ` (now in ${named.map((c) => c.name).join(', ')})` : ''}${words ? `: ${words.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`);
  const input: PipelineRunInput = {
    ticketKey: key,
    rewind: req.to,
    ...(plan.from ? { from: plan.from } : {}),
    // Words for Development or a later step are the writer's task (a later step: applied to the kept
    // code first, read by Self-Review, then the run goes on from that step); words for Research or Planning go to the planner
    ...(words && req.to !== 'research' && req.to !== 'planning' ? { task: words } : {}),
    ...(words && (req.to === 'research' || req.to === 'planning') ? { instructions: words, ...(previous ? { previous } : {}) } : {}),
  };
  return `${key}: back to ${label}. ${said.join('. ')}.\n\n${await deps.start(input)}`;
}

/** The planner's instructions for a change made outside the pipeline that has no approved plan. */
export function adoptInstructions(w: TicketWork): string {
  const shown = w.files.slice(0, 30).join(', ');
  return `The change for this ticket was already made outside the pipeline, by hand: ${workLine(w)}. Files: ${shown}${w.files.length > 30 ? ', ...' : ''}. Plan around it: say what it changes against the ticket and the acceptance criteria, and what is still missing (tests, docs, anything else). Do not plan to write it again.`;
}

export interface SyncRequest {
  key: string;
  /** The repository the work is in (`owner/name` or a checkout's name), when the agent knows it. */
  repo?: string;
  /** The folder the work is in, when the agent knows it. */
  worktree?: string;
  /** The repositories the work is in, when the agent knows several. */
  repos?: readonly string[];
}

/** Does this worktree hold uncommitted work (a pinned repo that keeps it stays pinned when other work is adopted)? */
async function holdsChange(git: GitRunner, path: string): Promise<boolean> {
  if (!(await fsp.stat(path).then((s) => s.isDirectory(), () => false))) return false; // the folder is gone: there is nothing to keep
  const r = await git.run('git', ['status', '--porcelain'], { cwd: path }).catch(() => undefined);
  return !r || r.code !== 0 || r.stdout.trim() !== ''; // git could not say: kept, never taken for "no work here"
}

/** The adopted work in words: one place, or one line per repository. */
const workLines = (ws: readonly TicketWork[]): string => ws.map((w) => workLine(w)).join('; ');

/**
 * The bookkeeping of adopting one place of work (the check at run start); see `adoptAll`.
 */
export async function adoptWork(key: string, w: TicketWork, deps: Pick<RedirectDeps, 'storagePath' | 'git' | 'memory'>): Promise<{ said: string[]; input: Omit<PipelineRunInput, 'ticketKey'> }> {
  return adoptAll(key, [w], deps);
}

/**
 * The bookkeeping of adopting the places of work (the chat's `syncRun`, and the check at run start): the run is pinned to their repositories, each worktree and
 * branch becomes the run's (another J.O.B.S worktree of the same checkout is left as it is, no longer used), and a plan approved for other repositories is no
 * longer taken as approved. Every place is adopted, one per repository, and a repository the run was already pinned to whose worktree still
 * holds a change stays pinned (it was unpinned before). Returns what it did, in words, and how the run resumes: at Self-Review, after Planning when no plan was
 * approved for the change.
 */
export async function adoptAll(key: string, ws: readonly TicketWork[], deps: Pick<RedirectDeps, 'storagePath' | 'git' | 'memory'>): Promise<{ said: string[]; input: Omit<PipelineRunInput, 'ticketKey'> }> {
  const said: string[] = [];
  const names = ws.map((w) => w.repo).join(', ');
  const current = await runCheckouts(deps.git, deps.storagePath, key);
  const moved = current.length > 0 && ws.some((w) => !current.some((p) => samePathIn(p, w.checkout)));
  const memo = await deps.memory.read(key).catch(() => undefined);
  const approved = Boolean(memo?.planApproved && memo.plan?.trim()) && !moved;
  const previous = !approved ? await previousPlan(deps, key) : undefined;
  // The plan question shows plan-KEY.md: an old plan is not shown next to the new question (the planner writes the new one there).
  if (!approved) await fsp.rm(planFile(deps.storagePath, key), { force: true }).catch(() => undefined);
  if (moved && memo?.planApproved) {
    await deps.memory.write(key, { ...memo, planApproved: false }).catch(() => undefined);
    said.push(`The plan approved earlier was for ${current.map((p) => basename(p)).join(', ')}, so a new one is written for ${names}`);
  }
  const state = new SetupState(deps.storagePath, key);
  const before = await state.readAll();
  const kept: string[] = [];
  for (const [slot, wt] of Object.entries(before.worktrees)) {
    if (ws.some((w) => samePathIn(wt, w.path))) continue;
    const origin = await checkoutOf(deps.git, wt);
    if (origin && ws.some((w) => samePathIn(origin, w.checkout))) {
      await state.forget(slot);
      said.push(`J.O.B.S's earlier worktree ${wt} is not used any more (left as it is)`);
    } else if ((before.repos ?? []).includes(slot) && (await holdsChange(deps.git, wt))) kept.push(slot);
  }
  await state.pin([...ws.map((w) => w.repo), ...kept]);
  for (const w of ws) await state.record(w.repo, w.branch, w.path);
  if (kept.length) said.push(`${kept.join(', ')} ${kept.length === 1 ? 'stays' : 'stay'} in the run: ${kept.length === 1 ? 'its worktree holds' : 'their worktrees hold'} a change too`);
  if (moved) said.push(`The run works in ${[...ws.map((w) => w.repo), ...kept].join(', ')} from now on; an earlier worktree is removed only when empty, otherwise kept and said`);
  said.push(approved ? 'The approved plan stands: the run resumes at Tests, then Self-Review, Checks, Validation, Docs, Commit & Push and the pull request' : "No plan was approved for this change: Planning first, with the change as the planner's context, then Self-Review and the rest");
  const ahead = ws.reduce((n, w) => n + w.ahead, 0);
  if (ahead > 0) said.push(`The ${plural(ahead, 'local commit')} ${ahead === 1 ? 'is' : 'are'} kept and pushed by Commit & Push`);
  const instructions = ws.length === 1 ? adoptInstructions(ws[0]!) : adoptInstructionsAll(ws);
  return {
    said,
    // /4: adopted work starts at Tests (its own tests are kept), then Self-Review reads it with its tests
    input: { from: 'tests', rewind: approved ? 'tests' : 'planning', adopted: workLines(ws), ...(approved ? {} : { instructions, ...(previous ? { previous } : {}) }) },
  };
}

/** The planner's instructions for a change made outside the pipeline in several repositories. */
export function adoptInstructionsAll(ws: readonly TicketWork[]): string {
  const per = ws.map((w) => `${w.repo}: ${w.files.slice(0, 30).join(', ')}${w.files.length > 30 ? ', ...' : ''}`).join('; ');
  return `The change for this ticket was already made outside the pipeline, by hand, in ${ws.length} repositories: ${workLines(ws)}. Files per repository: ${per}. Plan around it: say what it changes against the ticket and the acceptance criteria, and what is still missing (tests, docs, anything else). Do not plan to write it again.`;
}

/**
 * The check at run start: work of the ticket in a worktree J.O.B.S did not record for this run (a chat that worked outside the pipeline, a worktree made by
 * hand), with a change in it. The run's own worktrees are not "outside": their change is the run's resume material. Read only; never throws.
 */
export async function unadoptedWork(git: GitRunner, storagePath: string, key: string, checkouts: readonly { path: string; name: string }[]): Promise<TicketWork[]> {
  try {
    const s = await new SetupState(storagePath, key).readAll();
    const known = [...Object.values(s.worktrees), ...(s.left ?? [])];
    return (await detectTicketWork(git, key, checkouts)).filter((w) => w.inWorktree && (w.uncommitted.length > 0 || w.ahead > 0) && !known.some((p) => samePathIn(p, w.path)));
  } catch {
    return [];
  }
}

/**
 * Work done outside the pipeline, adopted. J.O.B.S reads from git where the ticket's work is; with a change it says what it found, closes every stale question
 * ("replaced: ..."), re-pins the run to that repository and worktree, and resumes it at Tests (then Self-Review, Checks, Validation, Docs, Commit & Push and the
 * PR as usual: the local commits are kept and pushed by Commit & Push). No approved plan for that change (or the plan was for another repository): Planning
 * first, with the change as the planner's context. Nothing made by hand is discarded.
 */
export async function syncRun(req: SyncRequest, deps: RedirectDeps): Promise<string> {
  const key = req.key.toUpperCase();
  const candidates = await deps.checkouts().catch(() => [] as Checkout[]);
  let scope: readonly Checkout[] = candidates;
  const asked = [...(req.repo?.trim() ? [req.repo.trim()] : []), ...(req.repos ?? []).map((r) => r.trim()).filter(Boolean)];
  if (asked.length) {
    const m = matchCheckouts(candidates, asked);
    if (m.found.length === 0 && !req.worktree) return `${asked.join(', ')} ${asked.length === 1 ? 'is' : 'are'} not checked out here, so J.O.B.S could not look for the work. The checkouts it sees: ${candidates.map((c) => c.name).join(', ') || 'none'}.`;
    // The repositories the run already works in stay in view, so naming one never drops the others' work
    const current = await runCheckouts(deps.git, deps.storagePath, key);
    scope = [...m.found, ...candidates.filter((c) => !m.found.includes(c) && current.some((p) => samePathIn(p, c.path)))];
  }
  const found = await detectTicketWork(deps.git, key, scope, req.worktree ? { worktree: req.worktree } : {});
  const work = found.filter((w) => w.uncommitted.length > 0 || w.ahead > 0);
  if (work.length === 0) {
    const where = found.length ? `${found.map((w) => `${w.branch} in ${w.repo}`).join(', ')} hold${found.length === 1 ? 's' : ''} no change of its own` : `no branch named after ${key} in ${scope.map((c) => c.name).join(', ') || 'the checkouts J.O.B.S sees'}`;
    return `No work of ${key} found outside the pipeline: ${where}. The run is as it was.`;
  }
  // Every repository's work is adopted (it was only the first), one worktree per repository: work is sorted so the named worktree comes first
  const take: TicketWork[] = [];
  const skipped: string[] = [];
  const ownFolder: TicketWork[] = [];
  for (const w of work) {
    if (!w.inWorktree) ownFolder.push(w);
    else if (take.some((x) => samePathIn(x.checkout, w.checkout))) skipped.push(`${workLine(w)} (another worktree of the same repository)`);
    else take.push(w);
  }
  const folderLine = (ws: readonly TicketWork[]): string => ws.map((w) => workLine(w)).join('; ');
  if (take.length === 0) {
    const w = ownFolder[0]!;
    const others = [...ownFolder.slice(1).map((x) => workLine(x)), ...skipped];
    return `Found ${workLine(w)}. That is your own folder: J.O.B.S works in its own worktree and never switches your folder. Commit what you want to keep there, switch the folder back to ${w.base?.replace(/^origin\//, '') ?? 'the default branch'}, then call jobsSyncPipeline again: the branch then opens in J.O.B.S's worktree and the run resumes from it.${others.length ? ` Also found: ${others.join('; ')}.` : ''}`;
  }
  const names = take.map((w) => w.repo).join(', ');
  const closed = deps.gates.replace(key, `adopted the work in ${names}`);
  if (!(await ended(key, deps, `adopted the work in ${names}`))) return `Found ${folderLine(take)}, but ${key}'s run was told to stop and is still finishing a model call, so nothing was changed yet. Call jobsSyncPipeline again in a moment.`;
  const adopted = await adoptAll(key, take, deps);
  const said = [`Adopted: ${folderLine(take)}`, ...(closed.length ? [`Closed ${plural(closed.length, 'pending question')} (${closed.map((g) => g.step).join(', ')}): replaced`] : []), ...adopted.said];
  if (ownFolder.length) said.push(`Also found in your own folder (not adopted: J.O.B.S never switches your folder): ${folderLine(ownFolder)}`);
  if (skipped.length) said.push(`Also found (not adopted): ${skipped.join('; ')}`);
  deps.note?.(key, `[jobs-devagent] adopted: ${folderLine(take)}`);
  const input: PipelineRunInput = { ticketKey: key, ...adopted.input };
  return `${said.join('. ')}.\n\n${await deps.start(input)}`;
}
