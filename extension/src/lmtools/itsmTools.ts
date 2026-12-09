// B2b M3: the ITSM tools, for the chat "ITSM - <number>". `vscode`-free; register.ts wires the ports. ITSM moved from an
// agent (the retired J.O.B.S ITSM agent) to tools: the ticket's chat opens in J.O.B.S Dev with the ITSM context loaded.
//
//   jobsItsmRead       the ticket: its record, journal (comments and work notes), SLA clocks, assignment, and the states the instance allows. READ ONLY,
//                      every role.
//   jobsItsmComment    a comment the caller sees                \
//   jobsItsmWorkNote   an internal work note                     |  Any agent in Dev mode (PO mode only reads ITSM). Live consequences, so the live check
//   jobsItsmAssign     assign the ticket to the person           |  runs first (liveGate.ts): the Planner, when the linked Jira ticket is in development; else
//   jobsItsmSetState   a state the instance offers (+ a note)    |  the person. Approve writes; refuse does not; ask-human raises it under
//   jobsItsmResolve    resolution code + notes                  /   Needs you with the EXACT text, and it writes once the person approved it. Then ONE
//                                                                   verified write through the same ItsmActions the cockpit's buttons use, which also
//                                                                   refuse any spend or budget.
//   jobsItsmCreate     a NEW ticket (incident, problem or catalog task): always the person's, with the exact fields, whatever the check says.
// The person's own cockpit clicks (Comment, Work note, Assign, Set state, Resolve) are not these tools: they stay direct, the person is the authority.
// Nothing here touches a secret or the sign-in. Every tool goes through `invokeGuarded`: the kill switch, degraded mode, the mode, the live gate.

import type { ItsmActionKind, ItsmOutcome } from '../itsm/actions.js';
import { createRequestProblem, ITSM_CREATE_TABLES, type ItsmCreateOutcome, type ItsmCreateRequest } from '../itsm/host.js';
import { itsmChatTitle } from '../itsm/chat.js';
import { spendIn } from '../itsm/spendGuard.js';
import type { LmToolDef, LmToolDeps } from './core.js';
import { contractOf } from './liveGate.js';

/** What the tools need of the cockpit's ITSM host (cockpit/panel.ts sets it; itsm/hub.ts holds it). */
export interface ItsmToolPorts {
  /** The context of a ticket as the chat gets it (gathered by code), by record number. */
  read(number: string): Promise<string>;
  /** One write through the consent-gated, verified path. */
  write(kind: ItsmActionKind, number: string, input: { text?: string; choice?: string }): Promise<ItsmOutcome>;
  /** B4: the end of Triage: the agent's verdict, recorded in J.O.B.S's own memory (NOT a write to ServiceNow). The row then reads "Needs routing". */
  triageResult(number: string, result: { verdict: string; reason: string; group?: string; reply?: string; notes?: string; cause?: string }): { ok: boolean; message: string };
  /** Creates a new ticket (the live gate was the consent). Absent: creating is not available in this window. */
  create?(request: ItsmCreateRequest): Promise<ItsmCreateOutcome>;
}

const NUMBER = /^[A-Za-z]{2,10}\d{4,12}$/;

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

const numberOf = (input: Record<string, unknown>): string | undefined => {
  const n = str(input, 'number')?.toUpperCase();
  return n && NUMBER.test(n) ? n : undefined;
};

const NEEDS_NUMBER = 'Needs number: the ITSM record number, like INC0012345 (it is in the chat title).';
const NOT_READY = 'ServiceNow is not connected in this window (sign in first), so nothing was read or written.';

/** The card's warning line when the text would be refused: the person is told before they are asked. */
const spendWarning = (text: string | undefined): string => (text && spendIn(text) ? '\n\nJ.O.B.S will REFUSE this write: the text contains spend or budget, which J.O.B.S never puts into a ticket.' : '');

interface WriteSpec {
  name: string;
  kind: ItsmActionKind;
  /** The title of the confirmation card. */
  question: (number: string, input: Record<string, unknown>) => string;
  /** The body of the card: exactly what will be written. */
  body: (number: string, input: Record<string, unknown>) => string;
  /** What the call needs besides the number; a string says what is missing. */
  check: (input: Record<string, unknown>) => string | undefined;
  input: (input: Record<string, unknown>) => { text?: string; choice?: string };
}

const WRITES: readonly WriteSpec[] = [
  {
    name: 'jobs_itsmComment',
    kind: 'comment',
    question: (n) => `Post this comment on ${n}?`,
    body: (n, i) => `The caller sees this comment on ${n}:\n\n${str(i, 'text') ?? ''}${spendWarning(str(i, 'text'))}`,
    check: (i) => (str(i, 'text') ? undefined : 'Needs text: the comment to post.'),
    input: (i) => ({ text: str(i, 'text')! }),
  },
  {
    name: 'jobs_itsmWorkNote',
    kind: 'work-note',
    question: (n) => `Add this work note on ${n}?`,
    body: (n, i) => `Only fulfillers see this internal work note on ${n}:\n\n${str(i, 'text') ?? ''}${spendWarning(str(i, 'text'))}`,
    check: (i) => (str(i, 'text') ? undefined : 'Needs text: the work note to add.'),
    input: (i) => ({ text: str(i, 'text')! }),
  },
  {
    name: 'jobs_itsmAssign',
    kind: 'assign',
    question: (n) => `Assign ${n} to you?`,
    body: (n) => `${n} will be assigned to you (the user signed in to ServiceNow). The write is checked afterwards.`,
    check: () => undefined,
    input: () => ({}),
  },
  {
    name: 'jobs_itsmSetState',
    kind: 'set-state',
    question: (n, i) => `Move ${n} to ${str(i, 'state') ?? '?'}?`,
    body: (n, i) => `${n} will be set to the state "${str(i, 'state') ?? '?'}" (it must be one the instance offers for this ticket).${str(i, 'note') ? `\n\nWith this work note:\n\n${str(i, 'note')}` : ''}${spendWarning(str(i, 'note'))}`,
    check: (i) => (str(i, 'state') ? undefined : 'Needs state: one of the states jobsItsmRead lists.'),
    input: (i) => ({ choice: str(i, 'state')!, ...(str(i, 'note') ? { text: str(i, 'note')! } : {}) }),
  },
  {
    name: 'jobs_itsmResolve',
    kind: 'resolve',
    question: (n) => `Resolve ${n}?`,
    body: (n, i) => `${n} will be RESOLVED with the resolution code "${str(i, 'code') ?? '?'}" and these resolution notes:\n\n${str(i, 'notes') ?? ''}${spendWarning(str(i, 'notes'))}`,
    check: (i) => (str(i, 'code') && str(i, 'notes') ? undefined : 'Needs code (a resolution code the instance offers) and notes (the resolution notes).'),
    input: (i) => ({ choice: str(i, 'code')!, text: str(i, 'notes')! }),
  },
];

const read: LmToolDef = {
  name: 'jobs_itsmRead',
  mode: 'any',
  costsModelCall: false,
  maxChars: 9000,
  async run(input, deps) {
    const n = numberOf(input);
    if (!n) return NEEDS_NUMBER;
    const ports = deps.itsm?.();
    if (!ports) return NOT_READY;
    return ports.read(n);
  },
};

/** The write in words, for the live check: the kind, the ticket and exactly what would be written. */
function actionOf(spec: WriteSpec, n: string, input: Record<string, unknown>): string {
  const i = spec.input(input);
  return `${spec.kind} on ${n}${i.choice ? ` (${spec.kind === 'resolve' ? 'resolution code' : 'state'} "${i.choice}")` : ''}${i.text ? `, text: ${i.text}` : ''}`;
}

/** The contract of an ITSM write: a Dev handoff or a Jira key given by Dev, else the Jira ticket J.O.B.S linked to the record. None: no contract. */
function itsmContract(input: Record<string, unknown>, deps: LmToolDeps, n: string): { key?: string; handoff?: string } | string {
  const c = contractOf(input, deps);
  if (typeof c === 'string' || c.key) return c;
  const linked = deps.itsmJiraOf?.(n);
  return linked ? { key: linked.toUpperCase() } : {};
}

function writeTool(spec: WriteSpec): LmToolDef {
  return {
    name: spec.name,
    mode: 'dev',
    costsModelCall: true,
    invocation: (input) => `J.O.B.S, ITSM: ${spec.kind} on ${numberOf(input) ?? '?'} (Planner-checked)`,
    // Live consequences: the live check first; its ask-human is a Needs you gate showing the exact text (itsmTools.test.ts pins that).
    live: {
      system: 'itsm',
      async describe(input, deps) {
        const n = numberOf(input);
        if (!n) return NEEDS_NUMBER;
        const missing = spec.check(input);
        if (missing) return missing;
        if (!deps.itsm?.()) return NOT_READY;
        const c = itsmContract(input, deps, n);
        if (typeof c === 'string') return c;
        return { ...c, item: n, action: actionOf(spec, n, input), why: str(input, 'why') ?? '(no reason given)' };
      },
      async card(input, _deps, concern) {
        const n = numberOf(input) ?? '?';
        return { title: spec.question(n, input), message: `${spec.body(n, input)}\n\nChecked before it is written:\n${concern}` };
      },
    },
    async run(input, deps) {
      const n = numberOf(input);
      if (!n) return NEEDS_NUMBER;
      const missing = spec.check(input);
      if (missing) return missing;
      const ports = deps.itsm?.();
      if (!ports) return NOT_READY;
      const out = await ports.write(spec.kind, n, spec.input(input));
      return out.ok ? `${out.message}` : `Not written: ${out.message}`;
    },
  };
}

/**
 * B4 M1: how Triage ends. The agent calls it ONCE, when it has read the ticket and concluded where it goes; J.O.B.S ranks the routing card's options from
 * it (together with evidence it gathers itself) and the person picks. It writes nothing to ServiceNow or Jira, so it has no confirmation card.
 */
const triageResult: LmToolDef = {
  name: 'jobs_itsmTriageResult',
  mode: 'any',
  costsModelCall: false,
  maxChars: 1200,
  async run(input, deps) {
    const n = numberOf(input);
    if (!n) return NEEDS_NUMBER;
    const verdict = str(input, 'verdict')?.toLowerCase();
    if (!verdict || !['defect', 'reassign', 'answer', 'other'].includes(verdict)) return 'Needs verdict: one of defect, reassign, answer or other.';
    const reason = str(input, 'reason');
    if (!reason) return 'Needs reason: one or two plain sentences on why.';
    const ports = deps.itsm?.();
    if (!ports) return NOT_READY;
    const g = str(input, 'group');
    const reply = str(input, 'reply');
    const cause = str(input, 'cause');
    const notes = str(input, 'notes');
    const out = ports.triageResult(n, { verdict, reason, ...(g ? { group: g } : {}), ...(reply ? { reply } : {}), ...(notes ? { notes } : {}), ...(cause ? { cause } : {}) });
    return out.ok ? out.message : `Not recorded: ${out.message}`;
  },
};

/** The create request from the tool's input. */
function createRequestOf(input: Record<string, unknown>): ItsmCreateRequest {
  const v = (k: string): string | undefined => str(input, k);
  return {
    shortDescription: v('shortDescription') ?? '',
    ...(v('table') ? { table: v('table')! } : {}),
    ...(v('description') ? { description: v('description')! } : {}),
    ...(v('group') ? { group: v('group')! } : {}),
    ...(v('impact') ? { impact: v('impact')! } : {}),
    ...(v('urgency') ? { urgency: v('urgency')! } : {}),
    ...(v('ticket') ? { jira: v('ticket')! } : {}),
  };
}

/** The new ticket in words: the card's body, and what the live check and the approval hash are about. */
function createText(r: ItsmCreateRequest): string {
  return [
    `Table: ${(r.table ?? 'incident').toLowerCase()}`,
    `Short description: ${r.shortDescription}`,
    r.group ? `Assignment group: ${r.group}` : 'Assignment group: (the instance default)',
    r.impact ? `Impact: ${r.impact}` : '',
    r.urgency ? `Urgency: ${r.urgency}` : '',
    r.jira ? `Linked to: ${r.jira.toUpperCase()}` : '',
    r.description ? `Description:\n${r.description}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * A new ServiceNow ticket. A new ticket lands in a team's queue and cannot be deleted from
 * J.O.B.S, so it is ALWAYS the person's: the live check gives its view, and the person approves the exact fields (Needs you, then the same call again).
 */
const create: LmToolDef = {
  name: 'jobs_itsmCreate',
  mode: 'dev',
  costsModelCall: true,
  invocation: (input) => `J.O.B.S, ITSM: create a ${(str(input, 'table') ?? 'incident').toLowerCase()} "${(str(input, 'shortDescription') ?? '?').slice(0, 80)}" (asks you first)`,
  live: {
    system: 'itsm',
    async describe(input, deps) {
      const r = createRequestOf(input);
      const problem = createRequestProblem(r);
      if (problem) return problem;
      if (!deps.itsm?.()?.create) return NOT_READY;
      const c = contractOf(input, deps);
      if (typeof c === 'string') return c;
      return { ...c, item: `new ${(r.table ?? 'incident').toLowerCase()}`, action: `create a ServiceNow ticket: ${createText(r)}`, why: str(input, 'why') ?? '(no reason given)', alwaysAsk: 'a new ticket lands in a team\'s queue and cannot be deleted from J.O.B.S', alwaysAskRule: 'itsm-create-asks' };
    },
    async card(input, _deps, concern) {
      const r = createRequestOf(input);
      const text = [r.shortDescription, r.description].filter(Boolean).join('\n');
      return { title: `Create this ${(r.table ?? 'incident').toLowerCase()} in ServiceNow?`, message: `${createText(r)}${spendWarning(text)}\n\nChecked before it is created:\n${concern}` };
    },
  },
  async run(input, deps) {
    const r = createRequestOf(input);
    const problem = createRequestProblem(r);
    if (problem) return problem;
    const ports = deps.itsm?.();
    if (!ports?.create) return NOT_READY;
    const out = await ports.create(r);
    return out.ok ? `${out.message} Its chat is ITSM - ${out.number}.` : `Not created: ${out.message}`;
  },
};

export const ITSM_TOOLS: readonly LmToolDef[] = [read, triageResult, ...WRITES.map(writeTool), create];

/** The tools that write to ServiceNow: live actions (Dev mode), Planner-checked in development, else the person's (a Needs you gate). */
export const ITSM_WRITE_TOOLS: readonly string[] = [...WRITES.map((w) => w.name), create.name];

export { ITSM_CREATE_TABLES };

/** The chat title of the ticket a tool call is about, so register.ts can file the calling chat under it. */
export function itsmChatOf(input: Record<string, unknown>): string | undefined {
  const n = numberOf(input);
  return n ? itsmChatTitle(n) : undefined;
}
