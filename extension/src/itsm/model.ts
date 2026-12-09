//
//   Phase (from the ITSM state plus whether a Jira counterpart exists; there is NO "Triage" state in ServiceNow):
//     New            unassigned
//     Triage         assigned, In Progress, no Jira counterpart (being read and investigated, no fault assigned yet)
//     Fixing         a counterpart exists and its run / ticket has started
//     Needs start    a counterpart exists and its run has not started
//     Fix in review  the counterpart's PR is open
//     On hold        any, with its reason; the SLA clock usually pauses
//     Resolved       read-only; leaves the section when Closed
//     Closed/Canceled  leave the section
//     anything else  shown as its own label, neutral (grey), logged once by the caller (`unknownState`)
//   Tone: the SLA's (the binding, most urgent task_sla): grey under 50%, yellow from 50%, red from 75% or breached; a paused SLA is grey.
//         The OWNER tone is blue "In Progress by Other" when it is assigned to anyone but me, and turns yellow / red again once the SLA closes in.
//   Label: a row that needs a human decision says "Needs X" (NEED_LABEL); waiting states keep their plain words (Waiting on CI, Waiting on
//         reviews, In Progress by Other, On hold).
// The state names are never hard-coded as VALUES (they differ per table and per instance): the instance's own label is classified by words.

import type { Tone } from '../queue/states.js';
import { NEED_LABEL, type ItsmLink, type ItsmNeed, type ItsmPhase, type ItsmRecord, type ItsmSla } from './types.js';

/** SLA thresholds: yellow from 50%, red from 75% or when breached. */
export const SLA_YELLOW_FROM = 50;
export const SLA_RED_FROM = 75;

export type SlaTone = Extract<Tone, 'grey' | 'yellow' | 'red'>;

export interface SlaView {
  name: string;
  tone: SlaTone;
  percentage: number;
  breached: boolean;
  paused: boolean;
  plannedEnd?: number;
  /** Milliseconds to the planned end (negative once past it). */
  msLeft?: number;
  /** "38 min left", "2 h 10 min left", "Breached 12 min ago", "SLA paused". */
  label: string;
}

export function slaTone(s: Pick<ItsmSla, 'percentage' | 'breached'> & { paused?: boolean }): SlaTone {
  if (s.paused) return 'grey';
  if (s.breached || s.percentage >= SLA_RED_FROM) return 'red';
  if (s.percentage >= SLA_YELLOW_FROM) return 'yellow';
  return 'grey';
}

const DONE_STAGES = new Set(['achieved', 'cancelled', 'canceled', 'completed', 'complete', 'not_applicable']);
const isPaused = (s: ItsmSla): boolean => s.stage === 'paused' || s.stage === 'pause';

/** "38 min left", "2 h 10 min left", "4 h left", "2 d left". */
export function timeLeftLabel(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min >= 1440) return `${Math.floor(min / 1440)} d left`;
  if (min >= 60) return min % 60 === 0 ? `${min / 60} h left` : `${Math.floor(min / 60)} h ${min % 60} min left`;
  return `${Math.max(min, 1)} min left`;
}

function breachedLabel(msPast: number | undefined): string {
  if (msPast === undefined || msPast < 60_000) return 'Breached';
  const min = Math.floor(msPast / 60_000);
  return min >= 1440 ? `Breached ${Math.floor(min / 1440)} d ago` : min >= 60 ? `Breached ${Math.floor(min / 60)} h ago` : `Breached ${min} min ago`;
}

/**
 * The binding SLA of a record: of the clocks still running, the most urgent (breached first, then the furthest along, then the earliest end).
 * Clocks that are done (achieved, cancelled) do not count. When every live clock is paused the answer is a paused view (grey, "SLA paused").
 * No live clock at all: undefined.
 */
export function bindingSla(slas: readonly ItsmSla[], now: number): SlaView | undefined {
  const live = slas.filter((s) => !DONE_STAGES.has(s.stage));
  if (live.length === 0) return undefined;
  const running = live.filter((s) => !isPaused(s));
  const pool = running.length > 0 ? running : live;
  const pick = [...pool].sort((a, b) => Number(b.breached) - Number(a.breached) || b.percentage - a.percentage || (a.plannedEnd ?? Infinity) - (b.plannedEnd ?? Infinity))[0]!;
  const paused = running.length === 0;
  const msLeft = pick.plannedEnd !== undefined ? pick.plannedEnd - now : undefined;
  const breached = !paused && (pick.breached || (msLeft !== undefined && msLeft < 0 && pick.percentage >= 100));
  return {
    name: pick.name,
    tone: slaTone({ percentage: pick.percentage, breached, paused }),
    percentage: pick.percentage,
    breached,
    paused,
    ...(pick.plannedEnd !== undefined ? { plannedEnd: pick.plannedEnd } : {}),
    ...(msLeft !== undefined ? { msLeft } : {}),
    label: paused ? 'SLA paused' : breached ? breachedLabel(msLeft !== undefined ? -msLeft : undefined) : msLeft !== undefined ? timeLeftLabel(msLeft) : '',
  };
}

// ---------------------------------------------------------------------------------------------------------------------- the state

export type StateKind = 'new' | 'in-progress' | 'on-hold' | 'resolved' | 'closed' | 'unknown';

const CLOSED = /^(closed\b.*|canceled|cancelled|cancel.*)$/i;
const RESOLVED = /^resolved$/i;
const HOLD = /\bhold\b|^pending\b|^awaiting\b/i;
const NEW = /^(new|open|draft|requested|submitted)$/i;
const PROGRESS = /progress|^active$|^implement|^assess$|^authori[sz]e$|^scheduled$|^review$|^work in/i;

/** What the instance's own state label means. The label is the instance's; the words are the only thing classified. */
export function stateKind(label: string): StateKind {
  const l = label.trim();
  if (CLOSED.test(l)) return 'closed';
  if (RESOLVED.test(l)) return 'resolved';
  if (HOLD.test(l)) return 'on-hold';
  if (NEW.test(l)) return 'new';
  if (PROGRESS.test(l)) return 'in-progress';
  return 'unknown';
}

// ---------------------------------------------------------------------------------------------------------------------- the classification

/** What the queue knows of the Jira counterpart of an ITSM ticket. */
export interface Counterpart {
  key: string;
  /** Jira's status name, when the board has the ticket. */
  status?: string;
  /** A J.O.B.S run of it exists (any stage). */
  runStarted: boolean;
  /** Its open pull requests, as the queue classified them. */
  prs: readonly { label: string; stateId: string }[];
  repos: number;
}

export interface ItsmClass {
  phase: ItsmPhase;
  /** The pill text. */
  label: string;
  tone: Tone;
  need?: ItsmNeed;
  sla?: SlaView;
  /** Who holds it ('' when nobody). */
  person: string;
  /** One sentence for the tooltip. */
  reason: string;
  /** The state label, when this build has no phase for it: the caller logs it once. */
  unknownState?: string;
}

const WAITING_PR = new Set(['waiting-on-ci', 'waiting-on-reviews', 'pipelines-running', 'draft-running']);
const JIRA_STARTED = /progress|develop|doing|started|review|testing|qa\b/i;

export function classifyItsm(rec: ItsmRecord, ctx: { now: number; link?: ItsmLink; counterpart?: Counterpart }): ItsmClass {
  const kind = stateKind(rec.state.label || rec.state.value);
  const sla = bindingSla(rec.sla, ctx.now);
  const slaT: SlaTone = sla?.tone ?? 'grey';
  const person = rec.assignee?.name ?? '';
  const other = !!rec.assignee && !rec.assignedToMe;
  const cp = ctx.counterpart;
  const base = { ...(sla ? { sla } : {}), person };
  if (kind === 'closed') return { ...base, phase: 'closed', label: rec.state.label, tone: 'grey', reason: `${rec.number} is ${rec.state.label.toLowerCase()}` };
  if (kind === 'resolved') return { ...base, phase: 'resolved', label: 'Resolved', tone: 'grey', reason: 'Resolved, awaiting closure (read-only)' };
  if (kind === 'unknown') return { ...base, phase: 'unknown', label: rec.state.label || rec.state.value || 'Unknown state', tone: 'grey', reason: `The instance state "${rec.state.label}" has no phase in J.O.B.S yet`, unknownState: rec.state.label || rec.state.value };
  if (kind === 'on-hold') {
    const why = rec.holdReason ? `: ${rec.holdReason}` : '';
    return { ...base, phase: 'on-hold', label: 'On hold', tone: slaT, reason: `On hold${why}${sla?.paused ? '; its SLA clock is paused' : ''}` };
  }
  if (!rec.assignee) {
    const need = rec.inMyGroup ? 'assignee' : undefined;
    return { ...base, phase: 'new', label: need ? NEED_LABEL[need] : 'New', tone: slaT, ...(need ? { need } : {}), reason: need ? 'In one of your groups and nobody is on it' : 'New and unassigned' };
  }
  // B4: a Jira ticket J.O.B.S made and moved to In Progress itself (`link.made`) has not started its run: Jira's status says nothing until Start.
  const statusCounts = !ctx.link?.made;
  const started = !!cp && (cp.runStarted || cp.prs.length > 0 || (statusCounts && cp.status !== undefined && JIRA_STARTED.test(cp.status)));
  const phase: ItsmPhase = cp ? (cp.prs.length > 0 ? 'fix-in-review' : started ? 'fixing' : 'start-pending') : 'triage';
  if (other) return { ...base, phase, label: 'In Progress by Other', tone: slaT !== 'grey' ? slaT : 'blue', reason: `Assigned to ${person}; its SLA colour shows once it closes in` };
  // Mine.
  const link = ctx.link;
  if (link?.needs === 'routing') return { ...base, phase: 'triage', label: NEED_LABEL.routing, tone: slaT, need: 'routing', reason: 'Triage is done: pick defect, reassign or answer, then resolve' };
  if (link?.needs === 'approval') return { ...base, phase, label: NEED_LABEL.approval, tone: slaT, need: 'approval', reason: 'The What-and-Why report waits for your approval' };
  if (cp) {
    if (cp.prs.length > 0) {
      const only = cp.prs.length === 1 ? cp.prs[0]! : undefined;
      const word = only && WAITING_PR.has(only.stateId) ? only.label : 'Fix in review';
      return { ...base, phase, label: word, tone: slaT, reason: `${cp.key} has ${cp.prs.length} open pull request${cp.prs.length === 1 ? '' : 's'}` };
    }
    if (started) return { ...base, phase, label: 'Fixing', tone: slaT, reason: `${cp.key} is being worked on` };
    return { ...base, phase, label: NEED_LABEL.start, tone: slaT, need: 'start', reason: `${cp.key} exists and its run has not started` };
  }
  if (link?.triaged) return { ...base, phase: 'triage', label: 'Triage', tone: slaT, reason: 'Triaged; no defect made yet' };
  return { ...base, phase: 'triage', label: NEED_LABEL.triage, tone: slaT, need: 'triage', reason: 'Assigned to you and not triaged yet' };
}

/** The row's meta: "<group or Jira key> · [N repos ·] [hold reason ·] <time left>". Parts that are not there are left out. */
export function itsmMeta(rec: Pick<ItsmRecord, 'group' | 'holdReason'>, c: Pick<ItsmClass, 'sla' | 'phase'>, cp?: Pick<Counterpart, 'key' | 'repos'>): string {
  const lead = cp?.key ?? rec.group?.name;
  return [lead, cp && cp.repos > 1 ? `${cp.repos} repos` : undefined, c.phase === 'on-hold' && rec.holdReason ? rec.holdReason : undefined, c.sla?.label || undefined].filter((p): p is string => !!p).join(' · ');
}
