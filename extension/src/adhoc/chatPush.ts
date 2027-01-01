// B7a M2: J.O.B.S owns the push of a chat job (Address comments, Fix failing pipelines, Touch-up, Resolve the conflicts). The agent keeps its terminal, but its
// worktree's push URL is disabled (chatWorktree.ts), so the work leaves only through here, after the gates, in this order:
//   0. the worktree is guarded, a branch is checked out, nothing is left uncommitted, the branch is not the default or a protected one (the floor, checked first
//      because it costs nothing, and again by the push itself), and the branch has not diverged from the remote;
//   1. the diff checks: the secret scan (refuses), the docs (refuse), the test-weakening check (F1a: listed on the card; autonomy never passes it);
//   2. Self mode (B5a) on the change: 0 blocking findings, or the stops of selfLoop.ts go to Needs you; a review that cannot run fails closed;
//   3. the consent card (a gate on the registry, its buttons carry the gate id), skipped only through `skip.commitPush` and never for a weakened test;
//   4. the push, from the REAL remote address, never forced, never to another ref than the checked-out branch.
// The plain `git push` shape never carries a flag or a `+` refspec: there is no argument through which a force push could arrive. `vscode`-free.

import { changedInDiff } from '../devagent/pipeline/docsLayout.js';
import type { GateAnswer } from '../devagent/pipeline/gates.js';
import { protectedBy } from '../devagent/pipeline/branchGuard.js';
import { decideLoop, newLoop, removedByFix, SELF_REVIEW_MAX_ROUNDS } from '../devagent/pipeline/selfLoop.js';
import { findingLine, type SelfReviewFinding, type SelfReviewResult } from '../devagent/pipeline/selfReview.js';
import { testWeakenings, weakeningLines } from '../devagent/pipeline/testWeakening.js';
import type { StructuredPlan } from '../devagent/pipeline/planContract.js';
import { pushConsent } from '../devagent/pipeline/pushConsent.js';
import type { CommandRunner } from '../wizard/ports.js';
import { guardWorktreePush, realPushTarget } from './chatWorktree.js';
import { PersistentLoops, type LoopMemo, type LoopMemory } from './roundStore.js';
import { plainRef } from '../live/refName.js';

export type ChatGate = 'worktree' | 'floor' | 'dirty' | 'diverged' | 'nothing' | 'secret' | 'docs' | 'tests-weakened' | 'self-review' | 'moved' | 'push' | 'consent' | 'workflow';

export type ChatPushOutcome =
  | { status: 'pushed'; branch: string; sha: string; /** No card was asked: `skip.commitPush` answered. */ auto: boolean }
  | { status: 'refused'; gate: ChatGate; message: string; findings?: SelfReviewFinding[] }
  | { status: 'needs-you'; gate: ChatGate; message: string }
  | { status: 'declined'; message: string };

export interface ConsentCard {
  key: string;
  worktree: string;
  branch: string;
  /** The remote address, credentials removed. */
  remote: string;
  files: string[];
  commits: string[];
  /** The list of test weakenings, when there are any (the card carries a guard no automatic answer passes). */
  weakened?: string;
  caution?: string;
  /** B8b M6: the consent wording for a workflow change or a destructive migration, and the guard no automatic answer passes. */
  consent?: string;
  guard?: string;
  review: string;
  title: string;
  message: string;
}

/** This window's memory of the Self mode rounds, per worktree and branch (a chat calls the push again after it fixed what the review found). */
export interface ChatPushState {
  loops: LoopMemory;
}
/** `roundsFile`: the rounds are also kept in run storage (adhoc/roundStore.ts), so a window restart cannot reset the loop's cap. Absent: this window's memory only. */
export const newChatPushState = (roundsFile?: string): ChatPushState => ({ loops: roundsFile ? new PersistentLoops(roundsFile) : new Map<string, LoopMemo>() });

export interface ChatPushPorts {
  runner: CommandRunner;
  state: ChatPushState;
  /** Self mode on the change. Absent: no reviewer in this host, and the push stops at Needs you. */
  review?(input: { key: string; worktree: string; branch: string; diff: string; files: string[]; decisions?: string[]; earlier?: string }): Promise<SelfReviewResult>;
  /**
   * The person's decisions on the ticket made after its plan was approved ("remove the register from the repository"). A decision is recorded only
   * after the person approves it on a gate of its own (never VS Code's card, never autonomy); Self-Review is told each one, and they take precedence over the plan.
   */
  decisions?: {
    read(key: string): Promise<string[]>;
    confirm(card: { key: string; worktree: string; branch: string; text: string }): Promise<GateAnswer>;
    add(key: string, text: string): Promise<void>;
  };
  /** The changed sources whose document the change leaves untouched (the repository's own structure). */
  docsGap(worktree: string, changes: { path: string; deleted: boolean }[]): Promise<string[]>;
  /** Is a probable secret in this text? (The sidecar's scan.) */
  scan(text: string): Promise<boolean>;
  /** The person's own protected-branch patterns, beyond the always-protected ones. */
  protectedBranches?(): string[];
  /** `jobs.autonomous.skip.commitPush`. */
  autoPush(): boolean;
  /** B8b M6: the ticket's approved plan as data (run storage), for the push consent wording. Absent or none: the wording is built from the changed files alone. */
  structuredPlan?(key: string): Promise<StructuredPlan | undefined>;
  /** The Self mode backstop (`jobs.review.rounds`). */
  rounds?(): number | undefined;
  /** The plan the person approved for this chat job (Address comments), when there is one. */
  jobPlan?(key: string): Promise<string | undefined>;
  /** Raises the consent card (a gate on the window's registry) and resolves with the first answer. */
  consent(card: ConsentCard): Promise<GateAnswer>;
  trace(line: string): void;
  /** The stage the push reached, for the job's Progress tab (one call per stage). Absent: not recorded. A failure of it never fails the push. */
  note?(step: ChatStep, status: 'running' | 'done' | 'failed', line: string, detail?: string): void | Promise<void>;
}

/** The chips of a chat job a push can write on (the ledger's CHAT_JOB_STEPS ids). */
export type ChatStep = 'plan' | 'address' | 'checks' | 'commit' | 'push' | 'reply';

export interface ChatPushInput {
  worktree: string;
  /** The ticket or pull request the job belongs to (the card is filed under it). */
  key?: string;
  remote?: string;
  /** A decision the person stated in the chat, to record on the ticket (they approve it first). */
  decision?: string;
  /** What the person must know before the yes (no chat job of J.O.B.S matches this worktree, say). With one, the card is always asked. */
  caution?: string;
}

// ---- the one push shape -------------------------------------------------------------------------------------------------------------------------

/**
 * The only push J.O.B.S makes: `git push <real address> HEAD:refs/heads/<branch>`. No option, no `+` refspec, no `--force`, no `--delete`, no mirror: the
 * branch is a plain name and the address cannot be an option. Throws on anything else, so a force push has no way in.
 */
export function chatPushArgs(address: string, branch: string): string[] {
  if (!plainRef(branch)) throw new Error(`'${branch}' is not a plain branch name, so nothing was pushed.`);
  if (!address || address.startsWith('-') || /[\0\r\n]/.test(address) || address.trim() !== address) throw new Error('The remote address is not usable, so nothing was pushed.');
  return ['push', address, `HEAD:refs/heads/${branch}`];
}

const redact = (url: string): string => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1');
const CONVENTIONAL_DEFAULTS = ['main', 'master', 'develop', 'trunk'];
const GIT_DIFF = ['-c', 'core.quotepath=off'];

const refused = (gate: ChatGate, message: string, findings?: SelfReviewFinding[]): ChatPushOutcome => ({ status: 'refused', gate, message, ...(findings ? { findings } : {}) });

/** A stage row for the Progress tab: a ledger error is traced, never thrown, so a row can never make the push fail. */
function noteStage(p: ChatPushPorts, step: ChatStep, status: 'running' | 'done' | 'failed', line: string, detail?: string): void {
  try {
    const r = p.note?.(step, status, line, detail);
    if (r && typeof r.catch === 'function') r.catch((e: unknown) => p.trace(`[jobs-chat-push] progress row not written: ${e instanceof Error ? e.message : String(e)}`));
  } catch (e) {
    p.trace(`[jobs-chat-push] progress row not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Runs the gates and, after the yes, the push. Never throws. */
export async function pushChatJob(ports: ChatPushPorts, input: ChatPushInput): Promise<ChatPushOutcome> {
  try {
    return await run(ports, input);
  } catch (err) {
    const message = `The push stopped on an error, so nothing was pushed: ${err instanceof Error ? err.message : String(err)}`;
    noteStage(ports, 'push', 'failed', message);
    return refused('push', message);
  }
}

async function run(p: ChatPushPorts, input: ChatPushInput): Promise<ChatPushOutcome> {
  const cwd = input.worktree;
  /** A refusal at `step`: one failed row with the reason's first line, then the refusal itself. */
  const stop = (step: ChatStep, gate: ChatGate, message: string, findings?: SelfReviewFinding[]): ChatPushOutcome => {
    noteStage(p, step, 'failed', message.split(/\r?\n/)[0]!);
    return refused(gate, message, findings);
  };
  const remote = input.remote ?? 'origin';
  const key = input.key ?? 'chat-job';
  const git = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    const r = await p.runner.run('git', args, { cwd });
    return { code: r.code, out: r.stdout.trim(), err: r.stderr.trim() };
  };

  // 0. the worktree, the branch, the floor
  if (!cwd || typeof cwd !== 'string') return refused('worktree', 'Needs worktree: the absolute folder of the linked worktree the job works in.');
  const g = await guardWorktreePush(p.runner, cwd, remote);
  if (!g.ok) return stop('checks', 'worktree', g.reason);
  const head = await git(['symbolic-ref', '-q', '--short', 'HEAD']);
  if (head.code !== 0 || !head.out) return stop('checks', 'floor', 'The worktree is on a detached HEAD: a commit there belongs to no branch, so nothing was pushed. Switch to the pull request\'s branch first.');
  const branch = head.out;
  if (!plainRef(branch)) return stop('checks', 'floor', `'${branch}' is not a plain branch name, so nothing was pushed.`);
  const def = await defaultBranch(git, remote);
  if (branch === def) return stop('checks', 'floor', `${branch} is the default branch, and J.O.B.S never pushes it. Work lands there only through a reviewed pull request.`);
  const rule = protectedBy(branch, p.protectedBranches?.() ?? []);
  if (rule) return stop('checks', 'floor', `${branch} is a protected branch (${rule}), and J.O.B.S never pushes it. Work lands there only through a reviewed pull request.`);
  const status = await git(['status', '--porcelain', '-uall']);
  if (status.code !== 0) return stop('checks', 'worktree', `git status failed: ${status.err.slice(0, 300)}`);
  // The floor passed: one Checks row, so a stop at `dirty` or `diverged` below does not leave the chips before it done with no rows.
  noteStage(p, 'checks', 'done', 'the branch can be pushed: not the default or a protected branch, the worktree guarded');
  if (status.out) return stop('commit', 'dirty', `The worktree has changes that are not committed (${status.out.split(/\r?\n/).length} path(s)), and what is reviewed is what is pushed. Commit them (with their documentation: jobsUpdateDocs), then call this again.`);

  // what is new: since the remote branch's tip, else since the default branch
  await git(['fetch', '--quiet', remote]);
  const tipRef = `refs/remotes/${remote}/${branch}`;
  const hasTip = (await git(['rev-parse', '--verify', '--quiet', tipRef])).code === 0;
  let since: string | undefined;
  if (hasTip) {
    if ((await git(['merge-base', '--is-ancestor', tipRef, 'HEAD'])).code !== 0) return stop('push', 'diverged', `${remote}/${branch} has commits this branch does not have, so a push would not be a fast-forward and J.O.B.S never forces. Merge or pull it into the branch first (fast-forward only or a merge), then call this again.`);
    since = tipRef;
  } else if (def) {
    for (const ref of [`${remote}/${def}`, def]) {
      const mb = await git(['merge-base', ref, 'HEAD']);
      if (mb.code === 0 && /^[0-9a-f]{7,40}$/.test(mb.out)) {
        since = mb.out;
        break;
      }
    }
  }
  if (!since) return stop('commit', 'nothing', 'J.O.B.S cannot tell what is new on this branch (no remote branch and no default branch to compare with), so nothing was pushed.');
  const ahead = await git(['rev-list', '--count', `${since}..HEAD`]);
  if (ahead.out === '0' || ahead.out === '') return stop('commit', 'nothing', `${branch} has nothing new to push.`);
  const subjects = (await git(['log', '--format=%h %s', '-n', '12', `${since}..HEAD`])).out.split(/\r?\n/).filter(Boolean);
  const headSha = (await git(['rev-parse', 'HEAD'])).out;

  // the change: a merge of the base counts only what its resolution changed
  const parents = (await git(['rev-list', '--parents', '-n', '1', 'HEAD'])).out.split(/\s+/).filter(Boolean).length - 1;
  let diff: string;
  if (parents >= 2) {
    const own = (await git(['show', '--cc', '--name-only', '--format=', 'HEAD'])).out.split(/\r?\n/).filter(Boolean);
    diff = own.length ? (await git([...GIT_DIFF, 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD^1', 'HEAD', '--', ...own])).out : '';
  } else {
    const d = await git([...GIT_DIFF, 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', since, 'HEAD']);
    if (d.code !== 0) return stop('checks', 'push', `git diff failed: ${d.err.slice(0, 300)}`);
    diff = d.out;
  }
  const changes = changedInDiff(diff);
  const files = changes.map((c) => c.path);

  // 1. the diff checks
  if (diff && (await p.scan(diff))) return stop('checks', 'secret', 'A probable secret is in this change, so nothing was sent to a model and nothing was pushed. Take it out of the commit (and out of history: it is in a commit), then call this again.');
  if (changes.length) {
    const gap = await p.docsGap(cwd, changes);
    if (gap.length) return stop('checks', 'docs', `The documentation is part of the change in this repository, and these changed files have no up-to-date document in it: ${gap.slice(0, 12).join(', ')}${gap.length > 12 ? `, and ${gap.length - 12} more` : ''}. Call jobsUpdateDocs with this worktree's path, commit the documents with the change, then call this again.`);
  }
  const weak = testWeakenings(diff);

  // A decision the person stated is recorded once they approve it here; every recorded decision goes to Self-Review
  const decided = input.decision?.trim();
  if (decided) {
    if (!input.key || !p.decisions) return stop('checks', 'consent', 'A decision is recorded on a ticket: name the ticket (ticketKey). Nothing was pushed.');
    const said = await p.decisions.confirm({ key: input.key, worktree: cwd, branch, text: decided });
    if (said.action !== 'approve' && said.action !== 'approve-subset') return stop('checks', 'consent', 'The person did not confirm the decision, so it was not recorded and nothing was pushed.');
    await p.decisions.add(input.key, decided);
    p.trace(`[jobs-chat-push] ${input.key}: the person's decision is recorded: ${decided.slice(0, 200)}`);
  }
  const decisions = input.key && p.decisions ? await p.decisions.read(input.key).catch(() => [] as string[]) : [];
  // What the branch already carries beyond its base (pushed earlier) is shown as context, so a criterion met by an earlier commit is not "missing"
  let earlier: string | undefined;
  if (hasTip && def) {
    for (const ref of [`${remote}/${def}`, def]) {
      const mb = await git(['merge-base', ref, tipRef]);
      if (mb.code !== 0 || !/^[0-9a-f]{7,40}$/.test(mb.out)) continue;
      const d = await git([...GIT_DIFF, 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', mb.out, tipRef]);
      if (d.code === 0 && d.out.trim()) earlier = d.out;
      break;
    }
  }
  if (earlier && (await p.scan(earlier))) earlier = undefined;

  // 2. Self mode
  let reviewLine = 'Self-Review: nothing of this branch\'s own to review (a merge that changed no file by hand).';
  let reviewMinor: string | undefined;
  if (diff) {
    const loopKey = `${cwd}|${branch}`;
    const mem = p.state.loops.get(loopKey) ?? { rounds: 0, loop: newLoop() };
    const needs = (message: string): ChatPushOutcome => {
      noteStage(p, 'checks', 'failed', message.split(/\r?\n/)[0]!);
      return { status: 'needs-you', gate: 'self-review', message };
    };
    if (!p.review) return needs('Needs you: J.O.B.S has no reviewer model in this window, and a push is not made without its own review. Ask the person to open the J.O.B.S window with its models ready, or to push it themselves.');
    const r = await p.review({ key, worktree: cwd, branch, diff, files, ...(decisions.length ? { decisions } : {}), ...(earlier ? { earlier } : {}) });
    if (!r.ok) return needs(`Needs you: Self-Review could not run (${r.reason.replace(/\s+/g, ' ').trim().slice(0, 240)}), so the change is not reviewed and not pushed. The commits stay in the worktree.`);
    mem.rounds += 1;
    const blocking = r.findings.filter((f) => f.severity === 'blocking');
    const decision = decideLoop({ cap: p.rounds?.() ?? SELF_REVIEW_MAX_ROUNDS, round: mem.rounds, blocking, state: mem.loop, removed: mem.loop.prevDiff ? removedByFix(mem.loop.prevDiff, diff) : [] });
    if (decision.action === 'stop') {
      p.state.loops.delete(loopKey);
      return needs(`Needs you: Self-Review stopped (${decision.reason}). The commits stay in the worktree; the person decides.\n${blocking.map(findingLine).join('\n')}`);
    }
    if (decision.action === 'fix') {
      mem.loop.history.push(blocking);
      mem.loop.prevDiff = diff;
      p.state.loops.set(loopKey, mem);
      return stop('checks', 'self-review', `Self-Review found ${blocking.length} blocking problem(s) (round ${mem.rounds}). Fix each one, commit the fix with its documentation, and call this again; nothing was pushed:\n${blocking.map(findingLine).join('\n')}`, blocking);
    }
    p.state.loops.delete(loopKey);
    const minor = r.findings.length - blocking.length;
    reviewLine = `Self-Review: no blocking problem${minor ? `, ${minor} minor` : ''}${r.model ? ` (${r.model})` : ''}${r.note ? `; ${r.note}` : ''}.`;
    // The minor findings are shown, not only counted
    reviewMinor = minor ? `Minor, not fixed:\n${r.findings.filter((f) => !blocking.includes(f)).map((f) => `- ${findingLine(f)}`).join('\n')}` : undefined;
  }

  // The checks passed, and the work is committed: one row each on the job's Progress tab.
  noteStage(p, 'checks', 'done', reviewLine, reviewMinor);
  noteStage(p, 'commit', 'done', `${ahead.out} commit${ahead.out === '1' ? '' : 's'} on ${branch}${subjects[0] ? `: ${subjects[0]}` : ''}`);

  // 3. the consent card, then 4. the push
  const target = await realPushTarget(p.runner, cwd, remote);
  if (!target) return stop('push', 'push', `J.O.B.S could not read where ${remote} really points, so nothing was pushed.`);
  // B8b M6: a workflow or a destructive migration is asked with its own words and a guard (Enforce rules): autonomy neither skips the card nor answers it.
  // The plan the person approved for this job and the decisions they confirmed cover a workflow file they name (asked, never refused)
  const jobPlan = input.key ? await p.jobPlan?.(input.key).catch(() => undefined) : undefined;
  const consent = pushConsent(await p.structuredPlan?.(key).catch(() => undefined), files, [...(jobPlan ? [jobPlan] : []), ...decisions]);
  if (consent?.refusal) return stop('push', 'workflow', consent.refusal);
  const card = buildCard({ key, worktree: cwd, branch, remote: redact(target), files, commits: subjects, review: reviewLine, ...(input.caution ? { caution: input.caution } : {}), ...(weak.length ? { weakened: weakeningLines(weak) } : {}), ...(consent ? { consent: consent.text } : {}), ...(consent?.guard ? { guard: consent.guard } : {}) });
  let auto = false;
  if (p.autoPush() && weak.length === 0 && !consent?.enforced && !input.caution) {
    auto = true;
    p.trace(`[jobs-chat-push] ${key}: ${branch} pushed without a card (jobs.autonomous.skip.commitPush)`);
  } else {
    noteStage(p, 'push', 'running', `waiting for the person's yes to push ${branch}`);
    const answer = await p.consent(card);
    const declined = (message: string): ChatPushOutcome => {
      noteStage(p, 'push', 'failed', message.split(/\r?\n/)[0]!);
      return { status: 'declined', message };
    };
    if (answer.action === 'decline') return declined(`The person declined the push of ${branch}. Nothing was pushed; the commits stay in the worktree.`);
    if (answer.action === 'revise') return declined(`The person sent it back instead of pushing: ${answer.instructions}\nNothing was pushed.`);
    if (answer.action === 'pick') return declined('That answer does not apply to a push. Nothing was pushed.');
    if (consent?.enforced && answer.action === 'approve' && answer.auto !== undefined) return stop('push', 'consent', `Nothing was pushed: this change needs the person's own answer (${consent.guard}), and autonomy never gives it.
${consent.text}`);
    if (weak.length > 0 && answer.action === 'approve' && answer.auto !== undefined) return stop('push', 'tests-weakened', `Nothing was pushed: the change weakens or removes tests, and only the person's own answer passes that (autonomy never does):\n${weakeningLines(weak)}`);
  }
  // the floor again, and the branch must be exactly what was reviewed
  if ((await git(['rev-parse', 'HEAD'])).out !== headSha || (await git(['symbolic-ref', '-q', '--short', 'HEAD'])).out !== branch) return stop('push', 'moved', 'The branch moved after it was reviewed, so nothing was pushed. Call this again.');
  const after = await git(['status', '--porcelain', '-uall']);
  if (after.out) return stop('push', 'dirty', 'The worktree changed after it was reviewed, so nothing was pushed. Commit or undo, then call this again.');
  const done = await git(chatPushArgs(target, branch));
  if (done.code !== 0) return stop('push', 'push', `The push was refused by git or a hook (nothing was forced):\n${(done.err || done.out).slice(0, 1500)}`);
  await git(['update-ref', tipRef, headSha]);
  noteStage(p, 'push', 'done', `pushed ${branch} (${headSha.slice(0, 8)})${auto ? ' without a card' : ''}`);
  p.trace(`[jobs-chat-push] ${key}: pushed ${branch} (${headSha.slice(0, 8)})${auto ? ' automatically' : ''}`);
  return { status: 'pushed', branch, sha: headSha.slice(0, 12), auto };
}

async function defaultBranch(git: (args: string[]) => Promise<{ code: number; out: string }>, remote: string): Promise<string | undefined> {
  const head = await git(['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`]);
  const named = head.code === 0 ? head.out.replace(new RegExp(`^refs/remotes/${remote}/`), '') : '';
  if (named && plainRef(named)) return named;
  for (const c of CONVENTIONAL_DEFAULTS) for (const ref of [`refs/remotes/${remote}/${c}`, `refs/heads/${c}`]) if ((await git(['rev-parse', '--verify', '--quiet', ref])).code === 0) return c;
  return undefined;
}

function buildCard(c: Omit<ConsentCard, 'title' | 'message'>): ConsentCard {
  const consent = c.consent ? `${c.consent}

` : '';
  const weakened = c.weakened ? `This change weakens or removes tests (J.O.B.S never does that on its own; approve only if you mean it):\n${c.weakened}\n\n` : '';
  const list = c.files.slice(0, 15).join('\n') + (c.files.length > 15 ? `\n... and ${c.files.length - 15} more` : '');
  return {
    ...c,
    title: `Push ${c.branch} to ${c.remote}`,
    message: `${c.caution ? `${c.caution}\n\n` : ''}${weakened}${consent}${c.review}\n\nCommits:\n${c.commits.join('\n')}\n\nFiles${c.files.length ? '' : ' (none changed by hand)'}:\n${list}\n\nJ.O.B.S pushes this branch itself, once, never forced. Repository hooks run; a hook that rejects stops it.`,
  };
}
