// The Ticket Viewer's actions, vscode-free. The board from the Inbox, made interactive: each ticket is classified from what
// Jira says (assignee, status) and what J.O.B.S knows (a branch or PR for it), and the card offers only what fits:
//
//   unassigned and not started     one button, "Assign to me & start" (assign, then the mapped transition: ONE approved write)
//   mine, not started              "Start": the same single approved write, without the assignment
//   mine, in progress              Start development, Refine, Open in Jira, View linked PRs
//   mine, in development           the live pipeline view and the branch, commits and PR
//   anyone else's, or done         a read-only card
//
// A click on the board never changes anything; only the card's button asks. Every write is requested from the approval port
// (`ViewerApprovals`), reports milestones, writes a trace line, and on a failure asks for a sanitised breakage report.

import type { TicketInput } from '../queue/states.js';
import type { Badge } from '../backlog/types.js';
import type { BoardTicket, IssueDetail } from '../inbox/feedTypes.js';
import type { ViewerApprovals } from './approvals.js';
import type { ViewerJira, JiraTransition } from './jira.js';
import { MilestoneTrack } from './milestones.js';
import { ticketKeyOfPr } from './prActions.js';
import { chooseTransition, projectOf, type TransitionMemory } from './transitions.js';
import type { Milestone, PrRow, ViewerAction } from './types.js';

export type TicketKind = 'unassigned' | 'mine-todo' | 'mine-in-progress' | 'in-development' | 'other' | 'done';

/** One ticket of the Jira board as the cockpit and the cache hold it (moved from the Ticket Viewer's page, which 2.2.0 cut). */
export interface TicketRowView {
  key: string;
  summary: string;
  status: string;
  assignee: string | null;
  kind: TicketKind;
  // What the queue state and the ignore patterns read (stage S4 and S5). All optional: an older cache or board lacks them.
  reporter?: string;
  created?: string;
  issuetype?: string;
  labels?: string[];
  components?: string[];
  /** The Jira Team (`team:` in jobs.tickets.ignore). */
  team?: { id: string; name: string } | null;
  sprint?: boolean;
  recent?: 'added' | 'updated';
  /** True when the backlog refinement already ran for it. */
  refined?: boolean;
  /** In a column PO mode's board reads as Ready (Dev's Ready group). */
  ready?: boolean;
}

/** The ticket as the state engine reads it. */
export function ticketInput(t: TicketRowView): TicketInput {
  return { key: t.key, summary: t.summary, status: t.status, assignee: t.assignee, ...(t.reporter ? { reporter: t.reporter } : {}), ...(t.created ? { created: t.created } : {}), ...(t.issuetype ? { issuetype: t.issuetype } : {}), ...(t.labels ? { labels: t.labels } : {}), ...(t.components ? { components: t.components } : {}), ...(t.team !== undefined ? { team: t.team } : {}), ...(t.sprint !== undefined ? { sprint: t.sprint } : {}), ...(t.recent ? { recent: t.recent } : {}), ...(t.refined !== undefined ? { refined: t.refined } : {}), ...(t.ready ? { ready: true } : {}) };
}

export type CardActionId = 'assign-start' | 'start' | 'start-dev' | 'refine' | 'refine-po' | 'resolve' | 'open-jira' | 'linked-prs' | 'pipeline';

export interface CardAction {
  id: CardActionId;
  label: string;
}

export interface DevelopmentInfo {
  branch?: string;
  prUrl?: string;
  commits?: number;
}

export interface TicketCard {
  key: string;
  summary: string;
  status: string;
  assignee: string | null;
  kind: TicketKind;
  /** Why this card is read-only, or what it is, in words. */
  note: string;
  actions: CardAction[];
  linkedPrs: PrRow[];
  development?: DevelopmentInfo;
  description?: string;
  /** Backlog refine-first: refined / N open ambiguities / not refined. Absent when the badge is not wired. */
  refinement?: Badge;
}

export interface BoardSource {
  /** `project`: the Jira project to read when the settings name none (a ticket's own prefix). */
  load(project?: string): Promise<{ tickets: BoardTicket[]; me?: string }>;
  issue(key: string): Promise<IssueDetail>;
}

export interface TicketActionsDeps {
  board: BoardSource;
  jira: ViewerJira;
  approvals: ViewerApprovals;
  /** `jobs.jira.transitions`, read per call. */
  transitions: () => Record<string, readonly string[]>;
  memory: TransitionMemory;
  /** Asked once when no configured name matches: which of Jira's transitions means "start"? `undefined` = no answer, nothing is written. */
  chooseTransition: (key: string, step: 'start', available: readonly JiraTransition[]) => Promise<string | undefined>;
  /** PRs that name this ticket (from the PRs Viewer's last listing and the Inbox feed). */
  linkedPrs?: (key: string) => PrRow[];
  /** A branch or PR exists for it: it is in development. */
  development?: (key: string) => DevelopmentInfo | undefined;
  /** The ticket's refinement badge (backlog refine-first); the card shows it and offers "Refine" / "Answer the open questions". */
  refinement?: (key: string) => Promise<Badge>;
  trace: (line: string) => void;
  breakage?: (action: string, stage: string) => Promise<string | undefined>;
  onMilestones?: (key: string, action: ViewerAction, milestones: readonly Milestone[]) => void;
  now?: () => number;
}

export type AssignOutcome =
  | { status: 'started'; transition: string; assigned: boolean }
  | { status: 'declined' | 'refused' | 'nothing_to_do' | 'no_transition' | 'error'; message: string };

const DONE_RE = /^(done|closed|resolved|complete|completed|released|won't do|cancell?ed)$/i;
const STARTED_RE = /progress|develop|doing|started|review|testing|qa\b/i;
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function classify(t: { status: string; assignee: string | null }, me: string | undefined, dev: DevelopmentInfo | undefined): TicketKind {
  if (DONE_RE.test(t.status.trim())) return 'done';
  const mine = !!me && !!t.assignee && t.assignee.toLowerCase() === me.toLowerCase();
  const started = STARTED_RE.test(t.status);
  if (t.assignee === null && !started) return 'unassigned';
  if (!mine) return 'other';
  if (!started) return 'mine-todo';
  return dev ? 'in-development' : 'mine-in-progress';
}

const ACTIONS: Record<TicketKind, CardAction[]> = {
  unassigned: [{ id: 'assign-start', label: 'Assign to me & start' }],
  'mine-todo': [{ id: 'start', label: 'Start (move to In Progress)' }],
  'mine-in-progress': [
    { id: 'start-dev', label: 'Start development' },
    { id: 'refine', label: 'Refine' },
    { id: 'open-jira', label: 'Open in Jira' },
    { id: 'linked-prs', label: 'View linked PRs' },
  ],
  'in-development': [
    { id: 'pipeline', label: 'Open the live pipeline' },
    { id: 'open-jira', label: 'Open in Jira' },
    { id: 'linked-prs', label: 'View linked PRs' },
  ],
  other: [
    { id: 'open-jira', label: 'Open in Jira' },
    { id: 'linked-prs', label: 'View linked PRs' },
  ],
  done: [
    { id: 'open-jira', label: 'Open in Jira' },
    { id: 'linked-prs', label: 'View linked PRs' },
  ],
};

const NOTE: Record<TicketKind, string> = {
  unassigned: 'Nobody has this and it has not started. One button assigns it to you and starts it, as one approved Jira write. Nothing changes until you press it.',
  'mine-todo': 'Assigned to you, not started. One button moves it to In Progress, as one approved Jira write.',
  'mine-in-progress': 'Assigned to you and in progress. Choose what to do next.',
  'in-development': 'J.O.B.S has a branch or pull request for this ticket. The live pipeline view shows its milestones.',
  other: 'Read-only: this ticket belongs to someone else.',
  done: 'Read-only: this ticket is done.',
};

export class TicketActions {
  private lastMe: string | undefined;
  private readonly tracks = new Map<string, Milestone[]>();
  private readonly now: () => number;

  constructor(private readonly deps: TicketActionsDeps) {
    this.now = deps.now ?? Date.now;
  }

  get me(): string | undefined {
    return this.lastMe;
  }

  milestonesOf(key: string, action: ViewerAction): readonly Milestone[] | undefined {
    return this.tracks.get(`${key}|${action}`);
  }

  private track(key: string, action: ViewerAction): MilestoneTrack {
    return new MilestoneTrack(action, (a, m) => {
      this.tracks.set(`${key}|${a}`, [...m]);
      this.deps.onMilestones?.(key, a, m);
    });
  }

  /** The board, each ticket classified. A read. */
  async board(project?: string): Promise<{ me: string | undefined; tickets: (BoardTicket & { kind: TicketKind })[] }> {
    const { tickets, me } = await this.deps.board.load(project);
    this.lastMe = me ?? this.lastMe;
    return { me: this.lastMe, tickets: tickets.map((t) => ({ ...t, kind: classify(t, this.lastMe, this.deps.development?.(t.key)) })) };
  }

  private async ensureMe(project?: string): Promise<string | undefined> {
    if (!this.lastMe) await this.board(project).catch(() => undefined);
    return this.lastMe;
  }

  /** The card for one ticket: read fresh from Jira, so a stale board cannot offer the wrong button. */
  async open(key: string): Promise<TicketCard> {
    const me = await this.ensureMe(projectOf(key));
    const detail = await this.deps.board.issue(key);
    const dev = this.deps.development?.(key);
    const kind = classify(detail, me, dev);
    const refinement = await this.deps.refinement?.(key).catch(() => undefined);
    const refinable = kind !== 'done' && kind !== 'in-development';
    const refineActions: CardAction[] = !refinable || !refinement ? [] : refinement.state === 'open' ? [{ id: 'resolve', label: 'Answer the open questions' }, { id: 'refine-po', label: 'Refine again' }] : [{ id: 'refine-po', label: 'Refine' }];
    return {
      key,
      summary: detail.summary,
      status: detail.status,
      assignee: detail.assignee,
      kind,
      note: NOTE[kind],
      actions: [...ACTIONS[kind], ...refineActions],
      ...(refinement ? { refinement } : {}),
      linkedPrs: this.deps.linkedPrs?.(key) ?? [],
      ...(dev ? { development: dev } : {}),
      ...(detail.description ? { description: detail.description } : {}),
    };
  }

  /** "Assign to me & start" (or "Start" on a ticket that is already mine): ONE approved write. */
  async assignAndStart(key: string): Promise<AssignOutcome> {
    const track = this.track(key, 'assign-start');
    track.running('transitions');
    let card: TicketCard;
    try {
      card = await this.open(key);
    } catch (err) {
      track.failed('transitions', msg(err));
      return { status: 'error', message: `Could not read ${key}: ${msg(err)}` };
    }
    const me = this.lastMe;
    if (card.kind !== 'unassigned' && card.kind !== 'mine-todo') {
      const readOnly = card.kind === 'other' || card.kind === 'done';
      const message = readOnly ? `${key} is read-only for you. ${card.note}` : `${key} is already in progress; there is nothing to start.`;
      track.failed('transitions', message);
      return { status: readOnly ? 'refused' : 'nothing_to_do', message };
    }
    if (card.kind === 'unassigned' && !me) {
      const message = 'J.O.B.S does not know your Jira user yet (no ticket on the board is assigned to you), so it cannot assign. Nothing was written.';
      track.failed('transitions', message);
      return { status: 'refused', message };
    }
    // Detect the transitions: never guess.
    let transition: JiraTransition;
    try {
      const available = await this.deps.jira.transitions(key);
      const project = projectOf(key);
      const picked = chooseTransition('start', available, this.deps.transitions(), this.deps.memory.recall(project, 'start'));
      if (picked.kind === 'matched') transition = picked.transition;
      else {
        this.deps.trace(`[jobs-viewers] ${key}: no configured 'start' transition matches (Jira offers: ${available.map((t) => t.name).join(', ') || 'none'}); asking once`);
        const name = available.length > 0 ? await this.deps.chooseTransition(key, 'start', available) : undefined;
        const hit = name ? available.find((t) => t.name === name) : undefined;
        if (!hit) {
          const message =
            available.length === 0
              ? `Jira offers no transition on ${key} right now, so it cannot be started. Nothing was written.`
              : "No transition was chosen for 'start', so nothing was written. Set jobs.jira.transitions, or choose one when asked.";
          track.failed('transitions', message);
          const report = await this.deps.breakage?.('transition-unknown', 'transition').catch(() => undefined);
          return { status: 'no_transition', message: `${message}${report ? ` A breakage report was written to ${report}.` : ''}` };
        }
        this.deps.memory.remember(project, 'start', hit.name);
        this.deps.trace(`[jobs-viewers] ${key}: remembered '${hit.name}' as the 'start' transition for ${project}`);
        transition = hit;
      }
    } catch (err) {
      track.failed('transitions', msg(err));
      return { status: 'error', message: `Could not read the transitions of ${key}: ${msg(err)}` };
    }
    track.done('transitions', transition.name);
    const assigning = card.kind === 'unassigned';
    track.running('awaiting_approval');
    const approval = await this.deps.approvals.request({
      kind: 'jira-assign-start',
      title: assigning ? `Assign ${key} to ${me} and move it to ${transition.name}` : `Move ${key} to ${transition.name}`,
      detail: `${key}: ${card.summary}\n\n${assigning ? `1. Assign it to ${me}.\n2. ` : ''}Apply the Jira transition '${transition.name}' (id ${transition.id}).\n\nOne approved write, under your name. J.O.B.S marks it "Written by J.O.B.S".`,
      approveLabel: assigning ? 'Assign and start' : 'Start',
    });
    if (!approval) {
      track.skipped('awaiting_approval', 'declined; nothing was written');
      track.skipped('assigned');
      track.skipped('started');
      this.deps.trace(`[jobs-viewers] jira-assign-start ${key}: declined, nothing written`);
      return { status: 'declined', message: 'Declined. Nothing was changed in Jira.' };
    }
    track.done('awaiting_approval', approval.automatic ? 'automatic' : 'approved');
    const runId = `viewer-start-${key.toLowerCase()}-${this.now().toString(36)}`;
    let stage: 'assign' | 'transition' = 'assign';
    try {
      if (assigning) {
        track.running('assigned');
        await this.deps.jira.assign(approval, key, me!, runId);
        track.done('assigned', me);
      } else track.skipped('assigned', 'already yours');
      stage = 'transition';
      track.running('started');
      await this.deps.jira.transition(approval, key, transition, runId);
      track.done('started', transition.name);
    } catch (err) {
      track.failed(stage === 'assign' ? 'assigned' : 'started', msg(err));
      this.deps.trace(`[jobs-viewers] jira-assign-start ${key}: ${stage} failed - ${msg(err)}`);
      const report = await this.deps.breakage?.('jira-assign-start', stage).catch(() => undefined);
      return { status: 'error', message: `The ${stage} failed: ${msg(err)}${report ? ` A breakage report was written to ${report}.` : ''}` };
    }
    this.deps.trace(`[jobs-viewers] jira-assign-start ${key}: ${assigning ? `assigned to ${me}, ` : ''}transitioned via '${transition.name}'${approval.automatic ? ' (autonomous)' : ''} - run ${runId}`);
    return { status: 'started', transition: transition.name, assigned: assigning };
  }

  /** The PR rows that name a ticket, for the card's "linked PRs". */
  static linkedFrom(rows: readonly PrRow[], key: string): PrRow[] {
    return rows.filter((r) => ticketKeyOfPr(r.title, r.headRef) === key);
  }
}
