// Ad-hoc work promoted to a ticket (Stage H). You have work on a branch and no ticket for it. J.O.B.S finds the ticket it
// belongs to WITHOUT a model first:
//
//   1. a ticket key already in the branch name or the commit messages (each key is looked up in Jira: a key that does not exist
//      is not a candidate);
//   2. otherwise a text search over the project's open tickets, using keywords from the changed files and the commit messages,
//      ranked by how many of the keywords each ticket's title and description holds.
//
// A model ranks the shortlist only when the user asks (`rank`), because that is a user-initiated model call. The best candidate
// is then confirmed through the approval port ("This looks like ABC-123: <title>. Use it?"): `jobs.adhoc.autoConfirmTicket` and
// autonomous mode answer that port, never this file. With no candidate the user types a key, or chooses Create, which drafts a
// story and hands the one write off to PO mode (handoff.ts), then returns to Dev. Whatever ticket is chosen, the branch and the
// run state are re-keyed with the existing TASK-0000 re-key (adhoc/rekey.ts), which follows `jobs.git.branchPattern`.

import { stripKeyTag, titleFromBranch, PLACEHOLDER_KEY } from '../adhoc/engine.js';
import { executeRekey, type RekeyPlanDto } from '../adhoc/rekey.js';
import type { CommandRunner, FoundPr, PullRequestPort, WorkspaceGitPort } from '../adhoc/ports.js';
import { unquoteGitPath } from '../devagent/gitStatus.js';
import { assertBranch } from '../live/allowList.js';
import type { RepoResolver } from '../live/ports.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import type { ViewerApprovals } from './approvals.js';
import { PoHandoff, type TicketDraft } from './handoff.js';
import { firstJsonObject, type ModelAsk } from './modelAsk.js';
import { MilestoneTrack } from './milestones.js';
import type { TicketFinder, TicketHit } from './ticketFinder.js';
import type { Milestone, ViewerAction } from './types.js';

export interface WorkFacts {
  repo: string;
  branch: string;
  /** The default branch the work is measured against. */
  base: string;
  /** Commit subjects on the branch since the base, newest first. */
  subjects: string[];
  /** Files the branch changes relative to the base. */
  files: string[];
  /** What the person asked for in the ad-hoc chat, their own messages in order (the intent behind the work). */
  intent?: string[];
  /** The branch's diff against the base, for what changed (clipped in the prompt). */
  diff?: string;
  /** The title the person gave the work. */
  title?: string;
}

export interface WorkPort {
  facts(): Promise<WorkFacts>;
}

export interface RekeyPort {
  run(facts: WorkFacts, newKey: string): Promise<{ renamed: boolean; newBranch: string; commands: string[] }>;
}

export type CandidateSource = 'branch' | 'commit' | 'search' | 'typed';

export interface Candidate {
  key: string;
  title: string;
  status: string;
  source: CandidateSource;
  /** Why it is a candidate, in words. */
  reason: string;
  /** How many keywords of the work its text holds (search only). */
  score: number;
}

export type PromoteOutcome =
  | { status: 'linked'; key: string; title: string; source: CandidateSource | 'created'; rekeyed: boolean; branch: string; commands: string[] }
  | { status: 'no_match' | 'declined' | 'refused' | 'error' | 'queued'; message: string; keywords?: string[] };

export interface PromoteOptions {
  /** A key the user typed. */
  key?: string;
  /** Ask the model to rank the shortlist (user-initiated). */
  rank?: boolean;
  /** No match: draft a ticket and hand the one write off to PO mode. */
  create?: boolean;
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const DONE_RE = /^(done|closed|resolved|complete|completed|released|won't do|cancell?ed)$/i;

/** Ticket keys in a text, in order, without the placeholder. */
export function keysIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]*-\d+)(?![A-Za-z0-9])/g)) {
    const key = m[1]!.toUpperCase();
    if (TICKET_KEY_RE.test(key) && key !== PLACEHOLDER_KEY && !out.includes(key)) out.push(key);
  }
  return out;
}

const STOP = new Set(['src', 'test', 'tests', 'spec', 'index', 'main', 'lib', 'app', 'add', 'adds', 'added', 'fix', 'fixes', 'fixed', 'update', 'updates', 'updated', 'the', 'and', 'for', 'with', 'from', 'into', 'file', 'files', 'use', 'using', 'make', 'change', 'changes', 'wip', 'feature', 'jobs', 'task', 'merge', 'this', 'that', 'json', 'readme', 'package', 'docs']);

/** The words that say what the work is about: file names and commit subjects, split on case and punctuation, most frequent first. */
export function keywordsFrom(files: readonly string[], subjects: readonly string[], max = 4): string[] {
  const counts = new Map<string, number>();
  const feed = (text: string): void => {
    for (const word of text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) {
      if (word.length < 4 || /^\d+$/.test(word) || STOP.has(word)) continue;
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  };
  for (const f of files) feed((f.split('/').pop() ?? f).replace(/\.[A-Za-z0-9]+$/, ''));
  for (const s of subjects) feed(s.replace(/\b[A-Za-z][A-Za-z0-9_]*-\d+\b/g, ''));
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([w]) => w);
}

/** The JQL for the text search: the project's open tickets that mention any keyword. Words are plain letters and digits, so nothing needs escaping. */
export function searchJql(project: string, keywords: readonly string[]): string {
  return `project = ${project} AND statusCategory != Done AND (${keywords.map((k) => `text ~ "${k}"`).join(' OR ')}) ORDER BY updated DESC`;
}

export function scoreHit(hit: Pick<TicketHit, 'title' | 'description'>, keywords: readonly string[]): number {
  const text = `${hit.title} ${hit.description}`.toLowerCase();
  const title = hit.title.toLowerCase();
  return keywords.reduce((n, k) => n + (text.includes(k) ? 1 : 0) + (title.includes(k) ? 1 : 0), 0);
}

/** The model's ranking, kept to keys that are on the shortlist. `none_fit` empties it. */
export function applyRanking(text: string, shortlist: readonly Candidate[]): Candidate[] | undefined {
  const parsed = firstJsonObject(text) as { ranked?: { key?: unknown; reason?: unknown }[]; none_fit?: unknown } | undefined;
  if (!parsed || typeof parsed !== 'object') return undefined;
  if (parsed.none_fit === true) return [];
  const byKey = new Map(shortlist.map((c) => [c.key, c]));
  const out: Candidate[] = [];
  for (const r of Array.isArray(parsed.ranked) ? parsed.ranked : []) {
    const c = typeof r.key === 'string' ? byKey.get(r.key.toUpperCase()) : undefined;
    if (c && !out.includes(c)) out.push({ ...c, reason: typeof r.reason === 'string' && r.reason ? `ranked by the model: ${r.reason.slice(0, 200)}` : c.reason });
  }
  return out.length > 0 ? out : undefined;
}

export function parseTicketDraft(text: string): TicketDraft | undefined {
  const o = firstJsonObject(text) as { title?: unknown; story?: unknown; why?: unknown; what?: unknown; edge_cases?: unknown; acceptance_criteria?: unknown } | undefined;
  if (!o || typeof o !== 'object') return undefined;
  const lines = (v: unknown, max: number): string[] => (Array.isArray(v) ? v : []).filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim()).slice(0, max);
  const title = typeof o.title === 'string' ? o.title.trim().slice(0, 200) : '';
  const story = typeof o.story === 'string' ? o.story.trim() : '';
  const criteria = lines(o.acceptance_criteria, 8);
  if (!title || !story || criteria.length === 0) return undefined;
  const why = typeof o.why === 'string' ? o.why.trim().slice(0, 1500) : '';
  const what = lines(o.what, 8);
  const edgeCases = lines(o.edge_cases, 8);
  return { title, story, criteria, ...(why ? { why } : {}), ...(what.length ? { what } : {}), ...(edgeCases.length ? { edgeCases } : {}) };
}

/** What the prompt may hold of each part. The whole block stays under `total`: the sidecar refuses a value over 24,000 characters. */
export const WORK_LIMITS = { intent: 8_000, message: 2_000, diff: 9_000, subjects: 60, files: 120, total: 22_000 } as const;

/** The person's messages, the first one whole (it usually says what the work is for), then the latest that fit. */
export function clipIntent(messages: readonly string[], limit: number = WORK_LIMITS.intent): string[] {
  const clipped = messages.map((m) => m.trim()).filter(Boolean).map((m) => (m.length > WORK_LIMITS.message ? `${m.slice(0, WORK_LIMITS.message)} [...]` : m));
  if (clipped.length === 0) return [];
  const [first, ...rest] = clipped;
  const kept: string[] = [];
  let used = first!.length;
  for (let i = rest.length - 1; i >= 0; i--) {
    if (used + rest[i]!.length > limit) break;
    used += rest[i]!.length;
    kept.unshift(rest[i]!);
  }
  return kept.length < rest.length ? [first!, `[${rest.length - kept.length} earlier message(s) left out]`, ...kept] : [first!, ...kept];
}

function workBlock(f: WorkFacts): string {
  const parts: string[] = [];
  if (f.title?.trim()) parts.push(`Title the person gave the work: ${f.title.trim()}`);
  const intent = clipIntent(f.intent ?? []);
  if (intent.length) parts.push(`What the person asked for in the chat where the work was done, in order:\n${intent.map((m) => `>>> ${m.replace(/\n/g, '\n    ')}`).join('\n')}`);
  parts.push(`Branch: ${f.branch}`);
  parts.push(`Commit messages:\n${f.subjects.slice(0, WORK_LIMITS.subjects).map((s) => `- ${s}`).join('\n') || '(none)'}`);
  parts.push(`Changed files:\n${f.files.slice(0, WORK_LIMITS.files).map((s) => `- ${s}`).join('\n') || '(none)'}${f.files.length > WORK_LIMITS.files ? `\n- ... and ${f.files.length - WORK_LIMITS.files} more` : ''}`);
  const diff = f.diff?.trim();
  const head = parts.join('\n\n').slice(0, WORK_LIMITS.total);
  const room = Math.min(WORK_LIMITS.diff, WORK_LIMITS.total - head.length - 40);
  if (!diff || room < 500) return head;
  return `${head}\n\nDiff (${diff.length > room ? 'the first part' : 'whole'}):\n${diff.slice(0, room)}`;
}

export interface PromotionDeps {
  work: WorkPort;
  finder: TicketFinder;
  /** `jobs.jira.projectKey`; empty falls back to the project of a key found in the work. */
  projectKey: () => string | undefined;
  approvals: ViewerApprovals;
  ask?: ModelAsk;
  handoff: PoHandoff;
  rekey: RekeyPort;
  trace: (line: string) => void;
  breakage?: (action: string, stage: string) => Promise<string | undefined>;
  onMilestones?: (key: string, action: ViewerAction, milestones: readonly Milestone[]) => void;
  /** D3: the ad-hoc work was linked with a ticket (chosen, typed or created). A change of work for the master chat. */
  onLinked?: (key: string) => void;
}

/**
 */
export async function findCandidates(finder: TicketFinder, projectKey: () => string | undefined, facts: WorkFacts): Promise<{ list: Candidate[]; keywords: string[] }> {
  const found: Candidate[] = [];
  const seen = new Set<string>();
  const consider = async (key: string, source: 'branch' | 'commit', reason: string): Promise<void> => {
    if (seen.has(key)) return;
    seen.add(key);
    const hit = await finder.lookup(key);
    if (hit && !DONE_RE.test(hit.status.trim())) found.push({ key, title: hit.title, status: hit.status, source, reason, score: 0 });
  };
  for (const key of keysIn(facts.branch)) await consider(key, 'branch', `the branch name ${facts.branch} names it`);
  for (const subject of facts.subjects) for (const key of keysIn(subject)) await consider(key, 'commit', `a commit message names it ("${subject.slice(0, 80)}")`);
  if (found.length > 0) return { list: found, keywords: [] };
  const keywords = keywordsFrom(facts.files, facts.subjects);
  const project = projectKey() || undefined;
  if (keywords.length === 0 || !project) return { list: [], keywords };
  const hits = await finder.search(searchJql(project, keywords), 10);
  const scored = hits
    .filter((h) => !DONE_RE.test(h.status.trim()))
    .map((h): Candidate => ({ key: h.key, title: h.title, status: h.status, source: 'search', reason: `its title or description mentions ${keywords.filter((k) => `${h.title} ${h.description}`.toLowerCase().includes(k)).join(', ') || 'the work'}`, score: scoreHit(h, keywords) }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score);
  return { list: scored, keywords };
}

export class AdhocPromotion {
  private readonly tracks = new Map<string, Milestone[]>();

  constructor(private readonly deps: PromotionDeps) {}

  milestones(): readonly Milestone[] | undefined {
    return this.tracks.get('promote');
  }

  private track(): MilestoneTrack {
    return new MilestoneTrack('promote', (a, m) => {
      this.tracks.set('promote', [...m]);
      this.deps.onMilestones?.('adhoc', a, m);
    });
  }

  /** The deterministic shortlist: keys in the branch or commits first, then the text search. Read-only; no model. */
  candidates(facts: WorkFacts): Promise<{ list: Candidate[]; keywords: string[] }> {
    return findCandidates(this.deps.finder, this.deps.projectKey, facts);
  }

  async promote(opts: PromoteOptions = {}): Promise<PromoteOutcome> {
    const track = this.track();
    track.running('candidates');
    let facts: WorkFacts;
    try {
      facts = await this.deps.work.facts();
    } catch (err) {
      track.failed('candidates', msg(err));
      return { status: 'error', message: `Could not read the work on this branch: ${msg(err)}` };
    }
    if (facts.branch === facts.base || facts.branch === 'HEAD') {
      const message = `This checkout is on ${facts.branch}, so there is no branch of ad-hoc work to promote. Check out the branch first.`;
      track.failed('candidates', message);
      return { status: 'refused', message };
    }
    let chosen: Candidate | undefined;
    let created = false;
    let keywords: string[] = [];
    if (opts.key) {
      const key = opts.key.trim().toUpperCase();
      if (!TICKET_KEY_RE.test(key) || key === PLACEHOLDER_KEY) {
        track.failed('candidates', `'${opts.key}' is not a real ticket key`);
        return { status: 'refused', message: `'${opts.key}' is not a ticket key like ABC-123.` };
      }
      const hit = await this.deps.finder.lookup(key);
      if (!hit) {
        track.failed('candidates', `Jira does not know ${key}`);
        return { status: 'refused', message: `Jira does not know ${key} (or you cannot see it), so the work was not linked.` };
      }
      chosen = { key, title: hit.title, status: hit.status, source: 'typed', reason: 'you typed it', score: 0 };
      track.done('candidates', `typed ${key}`);
    } else {
      let list: Candidate[];
      try {
        ({ list, keywords } = await this.candidates(facts));
      } catch (err) {
        track.failed('candidates', msg(err));
        return { status: 'error', message: `Could not look for the ticket: ${msg(err)}` };
      }
      if (opts.rank && list.length > 1 && this.deps.ask) {
        const answer = await this.deps.ask.ask('ticket-match', { WORK_BLOCK: workBlock(facts), CANDIDATES_BLOCK: list.map((c, i) => `[${i + 1}] ${c.key} (${c.status}): ${c.title}`).join('\n') });
        if (answer.ok) list = applyRanking(answer.text, list) ?? list;
        else this.deps.trace(`[jobs-viewers] ticket-match: the model did not rank (${answer.status}); keeping the deterministic order`);
      }
      track.done('candidates', list.length === 0 ? 'none' : `${list.length}: ${list.map((c) => c.key).join(', ')}`);
      chosen = list[0];
      if (!chosen) {
        if (!opts.create) {
          track.skipped('awaiting_approval');
          track.skipped('linked');
          track.skipped('rekeyed');
          return { status: 'no_match', message: 'No ticket matches this work. Type the ticket key, or choose Create a new ticket (J.O.B.S drafts it and hands the one write off to PO mode).', keywords };
        }
        const drafted = await this.draftTicket(facts);
        if (drafted.kind !== 'draft') {
          track.failed('awaiting_approval', drafted.message);
          return { status: drafted.kind === 'refused' ? 'refused' : 'error', message: drafted.message };
        }
        const project = this.deps.projectKey() || keysIn(`${facts.branch} ${facts.subjects.join(' ')}`)[0]?.split('-')[0];
        if (!project) {
          const message = 'Set jobs.jira.projectKey so the new ticket knows which project it belongs to.';
          track.failed('awaiting_approval', message);
          return { status: 'refused', message };
        }
        track.running('awaiting_approval', 'creating the ticket needs your approval (it waits first if a decision is pending)');
        const made = await this.deps.handoff.createTicket(project, drafted.draft);
        if (made.status !== 'created') {
          if (made.status === 'declined' || made.status === 'queued') {
            track.skipped('awaiting_approval', made.status === 'queued' ? 'a decision is still pending; nothing was created' : 'declined; nothing was created');
            track.skipped('linked');
            track.skipped('rekeyed');
          } else track.failed('awaiting_approval', made.message);
          return { status: made.status, message: made.message };
        }
        track.done('awaiting_approval', `created ${made.key}`);
        chosen = { key: made.key, title: drafted.draft.title, status: 'To Do', source: 'typed', reason: 'created for this work', score: 0 };
        created = true;
      } else {
        track.running('awaiting_approval');
        const approval = await this.deps.approvals.request({
          kind: 'ticket-match',
          title: `This looks like ${chosen.key}: ${chosen.title}. Use it?`,
          detail: `${chosen.key} (${chosen.status}): ${chosen.title}\nWhy: ${chosen.reason}.\n\nIf you agree, the branch and the run state are re-keyed to ${chosen.key}.${list.length > 1 ? `\n\nOther candidates: ${list.slice(1).map((c) => `${c.key} ${c.title}`).join('; ')}` : ''}`,
          approveLabel: 'Use it',
        });
        if (!approval) {
          track.skipped('awaiting_approval', 'declined');
          track.skipped('linked');
          track.skipped('rekeyed');
          this.deps.trace(`[jobs-viewers] ticket-match ${chosen.key}: declined`);
          return { status: 'declined', message: `Declined. Nothing was changed. Type the ticket key if you know it${list.length > 1 ? `, or pick another: ${list.slice(1).map((c) => c.key).join(', ')}` : ''}.` };
        }
        track.done('awaiting_approval', approval.automatic ? 'automatic' : 'approved');
        this.deps.trace(`[jobs-viewers] ticket-match ${chosen.key}: ${approval.automatic ? 'used automatically' : 'confirmed'} (${chosen.source})`);
      }
    }
    track.done('linked', `${chosen.key}: ${chosen.title}`);
    try {
      this.deps.onLinked?.(chosen.key);
    } catch (err) {
      this.deps.trace(`[jobs-viewers] promote: could not tell the master chat about ${chosen.key} - ${msg(err)}`);
    }
    track.running('rekeyed');
    try {
      const result = await this.deps.rekey.run(facts, chosen.key);
      track.done('rekeyed', result.renamed ? result.newBranch : 'the branch already follows the pattern');
      this.deps.trace(`[jobs-viewers] promote: ${facts.branch} linked to ${chosen.key}${result.renamed ? `, re-keyed to ${result.newBranch}` : ''}`);
      return { status: 'linked', key: chosen.key, title: chosen.title, source: created ? 'created' : chosen.source, rekeyed: result.renamed, branch: result.newBranch, commands: result.commands };
    } catch (err) {
      track.failed('rekeyed', msg(err));
      this.deps.trace(`[jobs-viewers] promote: re-key failed - ${msg(err)}`);
      const report = await this.deps.breakage?.('adhoc-rekey', 'rekey').catch(() => undefined);
      return { status: 'error', message: `${chosen.key} was chosen but the re-key failed: ${msg(err)}${report ? ` A breakage report was written to ${report}.` : ''}` };
    }
  }

  private draftTicket(facts: WorkFacts): Promise<{ kind: 'draft'; draft: TicketDraft } | { kind: 'refused' | 'error'; message: string }> {
    return draftTicketWith(this.deps.ask, facts);
  }
}

/** The ticket the model drafts for the work (title, story, acceptance criteria), through the `ticket-draft` prompt. 2026-10-27: on its own for adhoc/tickets.ts. */
export async function draftTicketWith(ask: ModelAsk | undefined, facts: WorkFacts): Promise<{ kind: 'draft'; draft: TicketDraft } | { kind: 'refused' | 'error'; message: string }> {
  if (!ask) return { kind: 'error', message: 'Drafting a ticket needs the model, which is not wired in this host.' };
  const answer = await ask.ask('ticket-draft', { WORK_BLOCK: workBlock(facts) });
  if (!answer.ok) return { kind: answer.status === 'refused' || answer.status === 'blocked' ? 'refused' : 'error', message: answer.message };
  const draft = parseTicketDraft(answer.text);
  return draft ? { kind: 'draft', draft } : { kind: 'error', message: 'The model answered in a way that could not be read as a ticket (a title, a story and acceptance criteria), so nothing was created.' };
}

// ---- the production ports ----------------------------------------------------------------------------------------------

interface AdhocSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** The facts of the work, from the workspace's own `git` (read-only shapes on the allow-list) and `gh repo view` for the default branch. */
export class GitWork implements WorkPort {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: string | undefined,
    private readonly git: WorkspaceGitPort,
    private readonly repos: RepoResolver,
  ) {}

  async facts(): Promise<WorkFacts> {
    const repo = await this.repos.resolveRepo();
    const branch = await this.git.currentBranch();
    const base = await this.git.defaultBranch(repo);
    if (branch === base || branch === 'HEAD') return { repo, branch, base, subjects: [], files: [] };
    assertBranch(branch);
    const log = await this.runner.run('git', ['log', '--oneline', `${base}..HEAD`], { cwd: this.cwd });
    if (log.code !== 0) throw new Error(`git log failed: ${log.stderr.trim().slice(0, 200)}`);
    const diff = await this.runner.run('git', ['diff', '--name-only', `${base}...HEAD`], { cwd: this.cwd });
    if (diff.code !== 0) throw new Error(`git diff failed: ${diff.stderr.trim().slice(0, 200)}`);
    const lines = (t: string): string[] => t.split('\n').map((l) => l.trim()).filter(Boolean);
    return { repo, branch, base, subjects: lines(log.stdout).map((l) => l.replace(/^[0-9a-f]{4,40}\s+/, '')), files: lines(diff.stdout).map(unquoteGitPath) };
  }
}

/** The existing TASK-0000 re-key: the sidecar plans (following `jobs.git.branchPattern`), `executeRekey` runs the commands, the ledger records it. */
export class SidecarRekey implements RekeyPort {
  constructor(
    private readonly deps: {
      sidecar: AdhocSidecar;
      storagePath: string;
      runner: CommandRunner;
      cwd: string | undefined;
      prs: PullRequestPort;
      branchPattern?: () => string | undefined;
    },
  ) {}

  async run(facts: WorkFacts, newKey: string): Promise<{ renamed: boolean; newBranch: string; commands: string[] }> {
    const { sidecar, storagePath } = this.deps;
    const pr: FoundPr | undefined = await this.deps.prs.find(facts.repo, facts.branch);
    const title = pr ? stripKeyTag(pr.title) : titleFromBranch(facts.branch);
    const pattern = this.deps.branchPattern?.()?.trim();
    const plan = await sidecar.request<RekeyPlanDto & { status: string; outcome?: { reason?: string } }>('adhoc/rekeyPlan', {
      storagePath,
      oldKey: PLACEHOLDER_KEY,
      newKey,
      branch: facts.branch,
      title,
      ...(pattern ? { pattern } : {}),
      ...(pr ? { currentPrTitle: pr.title } : {}),
    });
    if (plan.status !== 'planned') throw new Error(plan.outcome?.reason ?? 'the sidecar refused the re-key');
    let commands: string[] = [];
    const renamed = plan.newBranch !== facts.branch;
    if (renamed) commands = (await executeRekey(this.deps.runner, this.deps.cwd, facts.repo, plan, pr, this.deps.prs)).commands;
    else if (pr && pr.title !== plan.newPrTitle) {
      await this.deps.prs.retitle(facts.repo, pr.number, plan.newPrTitle);
      commands = [`gh pr edit ${pr.number} --repo ${facts.repo} --title ${plan.newPrTitle}`];
    }
    await sidecar
      .request('adhoc/rekeyRecord', { storagePath, oldKey: PLACEHOLDER_KEY, newKey, oldBranch: plan.oldBranch, newBranch: plan.newBranch, ...(pr ? { prUrl: pr.url } : {}) })
      .catch(() => undefined);
    return { renamed, newBranch: plan.newBranch, commands };
  }
}
