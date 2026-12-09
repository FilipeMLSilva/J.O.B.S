// The routing card after Triage. Pure. The ITSM agent ends Triage by recording a result (the tool `jobs_itsmTriageResult`); the ticket's row
// then reads "Needs routing" and the focus shows this card in the shipped `.decision` shape (`dopts`): the options with the one the EVIDENCE ranks first
// leading ("ranked first by the evidence"). Code gathers the evidence; the agent's verdict is the heaviest part of it, never the only part:
//   - the agent's verdict (what it concluded from the ticket, its journal and the related material)            +10 to its route
//   - the class of the ticket (an incident is a defect candidate; a request / task is an answer candidate)
//   - a Jira project mapped to the assignment group (a defect has somewhere to go)
//   - a reproduction in the journal (steps, an error)                                                          points at a defect
//   - a group the agent suggested (a reassignment has somewhere to go)
// "Other" is always last: it is the way out, never the recommendation. Free of `vscode`.

import type { FocusAction, FocusDecision } from '../cockpit/focus.js';
import type { ItsmTriage } from './types.js';

export type RouteId = 'defect' | 'reassign' | 'answer' | 'other';

export interface RouteOption {
  id: RouteId;
  name: string;
  note: string;
  lead?: boolean;
}

export interface RoutingEvidence {
  className: string;
  /** The assignment group's name. */
  group?: string;
  /** The Jira project `jobs.itsm.mapping` gives that group. */
  mappedProject?: string;
  /** The journal or description holds steps to reproduce or an error. */
  hasRepro: boolean;
  triage?: ItsmTriage;
}

const REQUEST_CLASS = /requested item|catalog|sc_req|sc_task|service request|(?<!change )request|task/i;
const INCIDENT_CLASS = /incident|problem|defect|bug/i;
const REPRO = /\b(steps? to reproduce|reproduc|expected|actual|stack ?trace|exception|error code|error:|http \d{3}|500|timeout|crash)/i;

/** True when a text reads like a reproduction or an error report. */
export const looksLikeRepro = (text: string): boolean => REPRO.test(text);

export const ROUTE_NAME: Readonly<Record<RouteId, string>> = {
  defect: 'Defect: create a Jira ticket',
  reassign: 'Reassign to another group',
  answer: 'Answer, then resolve',
  other: 'Other',
};

/** The options in their ranked order; the first (never Other) carries `lead`. */
export function rankRoutes(e: RoutingEvidence): RouteOption[] {
  const t = e.triage;
  const score: Record<RouteId, number> = { defect: 0, reassign: 0, answer: 0, other: -100 };
  if (INCIDENT_CLASS.test(e.className)) score.defect += 1;
  if (REQUEST_CLASS.test(e.className)) score.answer += 2;
  if (e.mappedProject) score.defect += 1;
  if (e.hasRepro) score.defect += 2;
  if (t?.group) score.reassign += 2;
  if (t?.reply) score.answer += 1;
  if (t && t.verdict !== 'other') score[t.verdict] += 10;
  const note: Record<RouteId, string> = {
    defect: [e.mappedProject ? `Goes to ${e.mappedProject}${e.group ? ` (${e.group})` : ''}` : 'Needs a Jira project (asked once)', 'moved to In Progress, assigned to you', t?.verdict === 'defect' ? t.reason : e.hasRepro ? 'the journal holds a reproduction' : ''].filter(Boolean).join(' · '),
    reassign: t?.group ? `${t.group}: ${t.verdict === 'reassign' ? t.reason : 'suggested by the triage'}` : 'Pick the group; you are unassigned after',
    answer: t?.verdict === 'answer' ? t.reason : t?.reply ? 'A reply is drafted: the caller gets it first, then you resolve the ticket in a second step' : 'Reply to the caller, then resolve it with a resolution code (two steps)',
    other: 'Say what you want in the ITSM chat',
  };
  const order: RouteId[] = ['defect', 'reassign', 'answer', 'other'];
  const ranked = [...order].sort((a, b) => score[b] - score[a] || order.indexOf(a) - order.indexOf(b));
  return ranked.map((id, n) => ({ id, name: ROUTE_NAME[id], note: note[id], ...(n === 0 ? { lead: true } : {}) }));
}

/** The routing card as the shipped decision card: one button per option (the lead one primary). Nothing is written by pressing one: each opens its own consent card. */
export function routingDecision(number: string, options: readonly RouteOption[], opts: { sla?: string; answered?: boolean } = {}): FocusDecision {
  const buttons: FocusAction[] = options.map((o) => ({ id: 'itsm-route', label: o.id === 'defect' ? 'Defect: create Jira ticket' : o.id === 'reassign' ? 'Reassign' : o.id === 'answer' ? (opts.answered ? 'Resolve' : 'Answer, then resolve') : 'Other', data: o.id, ...(o.lead ? { primary: true } : {}) }));
  return {
    title: `Where does ${number} go?`,
    label: 'Needs routing',
    text: `Triage of ${number} is done. Where does it go?`,
    sub: `Pick a route${opts.sla ? ` · ${opts.sla}` : ''}`,
    options: options.map((o) => ({ name: o.name, note: o.note, ...(o.lead ? { lead: true } : {}) })),
    foot: 'Pressing a button opens the exact write for you to confirm. Nothing is written yet.',
    tone: 'yellow',
    buttons,
  };
}
