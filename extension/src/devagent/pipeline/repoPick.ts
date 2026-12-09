// C1: the step that settles WHERE a run works, shared by the VS Code host and the headless host. It reads the ticket, runs the research step
// (its blocks are evidence), discovers the local checkouts, scores them (repoDeduce.ts) and returns the checkout(s) the run uses. A tie is
// ONE gate question ("Needs you"): the answer picks one or more, and "Answer in chat" works as for the other gates. The research text is
// handed to the session so it is not gathered twice. No `vscode` import.

import { basename } from 'node:path';
import type { ResearchSource } from '../../research/sources.js';
import { runResearch } from '../../research/step.js';
import { askText, deduceRepos, nameRegex, repoPart, type Checkout, type Deduction, type EvidenceBlock, type Scored } from './repoDeduce.js';
import type { ApprovalMeta } from '../../autonomy/approvals.js';
import type { DevAgentUi } from '../engine.js';
import type { GateAnswer, GateRepo } from './gates.js';
import { namesTicket } from './takeover.js';

export interface PickTicket {
  title: string;
  description?: string;
  labels?: string[];
  components?: string[];
}

export interface PickDeps {
  key: string;
  discover: () => Promise<Checkout[]>;
  getTicket: (key: string) => Promise<PickTicket>;
  research?: { sources: () => readonly ResearchSource[] };
  /** The repos a past ticket was worked in (SetupState's record). */
  pastRepos: (ticket: string) => Promise<string[]>;
  exists: (checkoutPath: string, rel: string) => Promise<boolean>;
  /** The one gate question. The host wires its approval port here (action `choose-repo`, step `repo`). */
  ask: (q: { title: string; detail: string; label: string; repos: GateRepo[] }) => Promise<GateAnswer>;
  /** `jobs.repo`: the name `gh` and the commands use when the chosen checkout is the configured one. */
  defaultRepo?: string;
  /** the repositories (`owner/name`) a whole-ticket takeover recorded: every one that has a PR or a branch of the ticket. Their
   * local checkouts are the run's repos, with no deduction and no question; one that is not checked out here is named in the trace. */
  required?: () => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  /** The repositories the person pinned the run to (a re-plan naming another repo, work adopted from outside the pipeline;
   * SetupState `repos`). Like `required`, with no deduction and no question; a name may be `owner/name` or a checkout's own name. */
  pinned?: () => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  /** The repositories where this ticket's run already has a worktree on disk (SetupState `worktrees`): a resume stays there, with no
   * deduction (a research that timed out had sent a resumed run to every configured repository). */
  worked?: () => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  trace: (line: string) => void;
}

const tail = (n: string): string => n.toLowerCase().split('/').slice(-2).join('/');

/** The checkouts a list of names points at (`owner/name`, `host/owner/name`, or a checkout's own name when only one checkout has it), and the names that match none. */
export function matchCheckouts(candidates: readonly Checkout[], names: readonly string[]): { found: Checkout[]; missing: string[] } {
  const found: Checkout[] = [];
  const missing: string[] = [];
  for (const r of names) {
    let c = candidates.find((x) => tail(x.name) === tail(r) || (x.ghName !== undefined && tail(x.ghName) === tail(r)));
    if (!c && !r.includes('/')) {
      const byName = candidates.filter((x) => repoPart(x.name).toLowerCase() === r.trim().toLowerCase());
      if (byName.length === 1) c = byName[0];
    }
    if (c && !found.includes(c)) found.push(c);
    else if (!c) missing.push(r);
  }
  return { found, missing };
}

/**
 * The checkouts the person's words name, in the order they are named. A name right after a
 * "not", "instead of", "rather than", "without" or "no" is the one to leave, not to use. A short one-word name ("api") only counts as `owner/name`.
 */
export function reposNamedIn(text: string, candidates: readonly Checkout[]): Checkout[] {
  const hits: { c: Checkout; at: number }[] = [];
  for (const c of candidates) {
    const part = repoPart(c.name);
    const short = !/[^a-z0-9]/i.test(part) && part.length <= 4;
    const res = [short ? undefined : nameRegex(part), ...(c.name.includes('/') ? [new RegExp(`(?<![\\w/-])${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i')] : [])].filter((r): r is RegExp => r !== undefined);
    let first: number | undefined;
    for (const re of res) {
      for (const m of text.matchAll(new RegExp(re.source, 'gi'))) {
        const before = text.slice(Math.max(0, m.index - 24), m.index).toLowerCase();
        if (/\b(?:not|instead of|rather than|without|no|away from|leave|drop)\s+(?:in\s+|the\s+)?$/.test(before)) continue;
        first = first === undefined ? m.index : Math.min(first, m.index);
      }
    }
    if (first !== undefined && !hits.some((h) => h.c.path === c.path)) hits.push({ c, at: first });
  }
  return hits.sort((a, b) => a.at - b.at).map((h) => h.c);
}

export type PickResult =
  | {
      ok: true;
      /** The primary first. */
      checkouts: Checkout[];
      /** The fenced research text for the writer prompt; undefined when the research step was not wired. */
      research?: string;
      how: Deduction['kind'];
      /** The repo name for `gh` and the commands of the primary. */
      repoName?: string;
    }
  | { ok: false; reason: string };

/** Unique labels for a question: two clones of one repo are told apart by their folder. */
function labels(candidates: readonly Scored[]): string[] {
  return candidates.map((c) => (candidates.filter((o) => o.checkout.name === c.checkout.name).length > 1 ? `${c.checkout.name} [${basename(c.checkout.path)}]` : c.checkout.name));
}

/** The `ask` of a host: the one gate question over the approval port's UI (popup + "Answer in chat"), or a plain yes/no without one. */
export function gateAsk(ui: DevAgentUi, key: string, runId: string): PickDeps['ask'] {
  return async (q) => {
    const meta: ApprovalMeta = { action: 'choose-repo', subject: key, gate: { runId, step: 'repo', repos: q.repos } };
    if (ui.confirmGate) return ui.confirmGate(q.title, q.detail, q.label, meta);
    return (await ui.confirm(q.title, q.detail, q.label, { action: 'choose-repo', subject: key })) ? { action: 'approve' } : { action: 'decline' };
  };
}

/**
 * The repositories a ticket's recorded worktrees stand for, counting only a worktree that still exists AND is on a branch named after the
 * ticket. A stale record (a folder that is gone, a worktree on another ticket's branch or on the default branch) never decides where a new run goes.
 */
export async function liveWorktreeRepos(worktrees: Readonly<Record<string, string>>, key: string, io: { exists: (path: string) => Promise<boolean>; branchOf: (path: string) => Promise<string | undefined> }): Promise<string[]> {
  const out: string[] = [];
  for (const [repo, path] of Object.entries(worktrees)) {
    if (!(await io.exists(path).catch(() => false))) continue;
    const branch = (await io.branchOf(path).catch(() => undefined))?.trim();
    if (branch && namesTicket(branch, key)) out.push(repo);
  }
  return out;
}

export async function pickRepos(deps: PickDeps): Promise<PickResult> {
  const { key, trace } = deps;
  const candidates = await deps.discover();
  let ticket: PickTicket = { title: '', description: '', labels: [] };
  try {
    ticket = await deps.getTicket(key);
  } catch (err) {
    trace(`[jobs-devagent] repo: could not read ${key} for the repo choice (${err instanceof Error ? err.message.slice(0, 120) : 'error'}); the configured repos are used`);
  }
  // The research runs first: its comments, links and docs hits are evidence. It is only worth gathering when there is a choice to make.
  let researchText: string | undefined;
  let blocks: EvidenceBlock[] = [];
  if (deps.research) {
    const r = await runResearch({ profile: 'dev', sources: deps.research.sources, trace }, { key, title: ticket.title, description: ticket.description ?? '' });
    researchText = r.text;
    blocks = r.blocks.map((b) => ({ source: b.source, title: b.title, text: b.text, ...(b.ref ? { ref: b.ref } : {}) }));
  }
  const pastRepos: { ticket: string; repos: string[] }[] = [];
  for (const b of blocks) {
    if (b.source === 'archive' && b.ref && /^[A-Z][A-Z0-9]+-\d+$/i.test(b.ref) && b.ref.toUpperCase() !== key.toUpperCase() && pastRepos.length < 10) {
      const repos = await deps.pastRepos(b.ref).catch(() => [] as string[]);
      if (repos.length > 0) pastRepos.push({ ticket: b.ref, repos });
    }
  }
  const pinned = [...((await Promise.resolve(deps.pinned?.()).catch(() => undefined)) ?? [])];
  if (pinned.length > 0) {
    const { found, missing } = matchCheckouts(candidates, pinned);
    if (missing.length) trace(`[jobs-devagent] repo: pinned, but not checked out here: ${missing.join(', ')}`);
    if (found.length > 0) {
      const primary = found[0]!;
      trace(`[jobs-devagent] repo: pinned -> ${found.map((c) => c.name).join(', ')} (you chose ${found.length === 1 ? 'this repository' : 'these repositories'} for ${key})`);
      const repoName = (primary.isDefault || candidates.length === 1 ? deps.defaultRepo : undefined) ?? primary.ghName;
      return { ok: true, checkouts: found, ...(researchText !== undefined ? { research: researchText } : {}), how: found.length > 1 ? 'multi' : 'single', ...(repoName ? { repoName } : {}) };
    }
  }
  const required = [...((await Promise.resolve(deps.required?.()).catch(() => undefined)) ?? [])];
  if (required.length > 0) {
    const { found, missing } = matchCheckouts(candidates, required);
    if (missing.length) trace(`[jobs-devagent] repo: takeover: not checked out here, so not part of this run: ${missing.join(', ')} (clone them next to the others to include them)`);
    if (found.length > 0) {
      const primary = found[0]!;
      trace(`[jobs-devagent] repo: takeover -> ${found.map((c) => c.name).join(', ')} (every repository with a pull request or a branch of ${key})`);
      const repoName = (primary.isDefault || candidates.length === 1 ? deps.defaultRepo : undefined) ?? primary.ghName;
      return { ok: true, checkouts: found, ...(researchText !== undefined ? { research: researchText } : {}), how: found.length > 1 ? 'multi' : 'single', ...(repoName ? { repoName } : {}) };
    }
  }
  // A recorded worktree decides only after a takeover's exact repositories (`required`), and only a live one on the ticket's own branch counts (host.ts `liveWorktreeRepos`).
  const worked = [...((await Promise.resolve(deps.worked?.()).catch(() => undefined)) ?? [])];
  if (worked.length > 0) {
    const { found } = matchCheckouts(candidates, worked);
    if (found.length > 0) {
      const primary = found[0]!;
      trace(`[jobs-devagent] repo: resumed -> ${found.map((c) => c.name).join(', ')} (the run's worktree for ${key} is there)`);
      const repoName = (primary.isDefault || candidates.length === 1 ? deps.defaultRepo : undefined) ?? primary.ghName;
      return { ok: true, checkouts: found, ...(researchText !== undefined ? { research: researchText } : {}), how: found.length > 1 ? 'multi' : 'single', ...(repoName ? { repoName } : {}) };
    }
  }
  const d = await deduceRepos({
    ticket: { key, title: ticket.title, description: ticket.description ?? '', labels: ticket.labels ?? [], ...(ticket.components ? { components: ticket.components } : {}) },
    candidates,
    blocks,
    pastRepos,
    exists: deps.exists,
  });
  const done = (checkouts: Checkout[], how: Deduction['kind'], why: string): PickResult => {
    const primary = checkouts[0]!;
    trace(`[jobs-devagent] repo: ${how} -> ${checkouts.map((c) => c.name).join(', ')} (${why.slice(0, 300)})`);
    const repoName = (primary.isDefault || candidates.length === 1 ? deps.defaultRepo : undefined) ?? primary.ghName;
    return { ok: true, checkouts, ...(researchText !== undefined ? { research: researchText } : {}), how, ...(repoName ? { repoName } : {}) };
  };
  switch (d.kind) {
    case 'none':
      trace('[jobs-devagent] repo: no checkout found');
      return { ok: false, reason: d.reason };
    case 'single':
      return done([d.chosen.checkout], 'single', d.why);
    case 'multi':
      return done(d.chosen.map((s) => s.checkout), 'multi', d.why);
    case 'fallback':
      return done(d.chosen, 'fallback', d.why);
    case 'ask': {
      const names = labels(d.candidates);
      const q = askText(d.candidates.map((c, i) => ({ ...c, checkout: { ...c.checkout, name: names[i]! } })), key, d.why);
      const answer = await deps.ask({ ...q, repos: d.candidates.map((c, i) => ({ repo: names[i]!, files: c.reasons.length > 0 ? c.reasons : ['no evidence in the ticket'] })) });
      if (answer.action === 'decline') return { ok: false, reason: `You did not choose a repository for ${key}, so nothing was written.` };
      const picked = answer.action === 'approve-subset' ? d.candidates.filter((_, i) => answer.repos.includes(names[i]!)) : [d.candidates[0]!];
      if (picked.length === 0) return { ok: false, reason: `None of the repositories named (${answer.action === 'approve-subset' ? answer.repos.join(', ') : ''}) is one of the candidates, so nothing was written.` };
      return done(picked.map((p) => p.checkout), 'ask', `chosen by you from ${names.join(', ')}`);
    }
  }
}
