// The gate in front of every agent-callable action with LIVE consequences: an AWS change, an ITSM comment, work note, assignment,
// state change or resolution; anything with a direct real-world effect. NOT code edits in a worktree (the writer, jobsDevAgent): those keep their
// own gates. A tool opts in with `live` on its LmToolDef; `invokeGuarded` (core.ts) then runs `liveGateRun` before the tool acts, so no live tool
// can skip it. Any agent may call one (Dev mode; PO mode only reads, the tools are `mode: 'dev'`); the Planner double-checks (in development),
// the agent's own tool call executes.
//
// The live check (devagent/liveCheck.ts: AWS and ITSM, the Planner in development, else the person) decides:
//   approve    the tool acts;
//   refuse     nothing is done, the reason goes back to the agent (final unless the plan or the action changes);
//   ask-human  nothing runs yet: a LIVE-ACTION gate (gates.ts, step `live`) is raised for the ticket, so the cockpit shows it under Needs you
//              (Approve this action / Refuse / Change it in chat) and the person is notified once; the tool tells the agent to ask the person with
//              the option picker and answer the gate with jobsAnswerGate. The action runs only when a later call finds an APPROVED answer recorded
//              for that EXACT action (a hash of the system, the ticket and the action), once, within LIVE_APPROVAL_MINUTES. Never VS Code's
//              confirmation card: its "Always allow" could skip it. Never skipped by autonomous mode.
// In the editor the check runs in `prepareInvocation` and its decision reaches `invoke` under a Symbol key the model cannot forge; a host without
// that step runs the check at invoke time. `confirmedByPerson: true` (the agent asks for the person) raises the gate even when the check approves,
// and so does a subject with `alwaysAsk` (an AWS change in an environment marked prod).
// `vscode`-free.

import { createHash } from 'node:crypto';
import type { LiveCheckInput, LiveCheckResult, LiveSystem } from '../devagent/liveCheck.js';
import { gateRegistry } from '../devagent/pipeline/gateHub.js';
import { LIVE_APPROVAL_MINUTES, type GateAnswer, type GateRegistry, type PendingGate } from '../devagent/pipeline/gates.js';
import type { LmToolDef, LmToolDeps } from './core.js';
import { hardlines } from '../hardlines/index.js';

/** What the live check is asked about, once the tool's own hard checks passed. */
export interface LiveSubject {
  key?: string | undefined;
  /** What the person's question is filed under when there is no ticket (an ITSM record number). */
  item?: string | undefined;
  handoff?: string | undefined;
  action: string;
  why: string;
  /** Why this action always goes to the person, even when the check approves (an AWS change in an environment marked prod). */
  alwaysAsk?: string | undefined;
  /** Which hardline rule holds `alwaysAsk`: the AWS prod rule (the default) or the ITSM create rule. Warn on one never reaches the other. */
  alwaysAskRule?: 'prod-always-to-person' | 'itsm-create-asks' | undefined;
  /** Why this AWS change is not on the allow-list of its environment (jobs.aws.allowedWrites): the person decides, and the Planner is not asked. */
  notAllowed?: string | undefined;
}

export interface LiveAction {
  system: LiveSystem;
  /** The tool's hard checks, then what the live check is asked about. A string refuses: nothing is asked and nothing is done. */
  describe(input: Record<string, unknown>, deps: LmToolDeps): Promise<string | LiveSubject>;
  /** What the person is shown when the check asks for them (or the agent asked for the person): exactly what will be done, and the check's view. */
  card(input: Record<string, unknown>, deps: LmToolDeps, concern: string): Promise<{ title: string; message: string }>;
}

/** The question for the person: what the live-action gate is raised with. */
export interface LiveAsk {
  /** liveActionHash of the action: an approval is for this exact action only. */
  hash: string;
  /** The ticket (or record) the gate is filed under. */
  key: string;
  system: LiveSystem;
  action: string;
}

export type LiveDecision =
  /** `approval`: the hash of the person's approved answer this call runs on (spent once, when it acts). */
  | { kind: 'run'; check?: LiveCheckResult; approval?: string }
  | { kind: 'refuse'; text: string }
  | { kind: 'ask'; card: { title: string; message: string }; concern: string; ask: LiveAsk };

/** The input key the editor host fills with the decision `prepareInvocation` made. A Symbol: a model's JSON input cannot carry one. */
export const LIVE_DECISION: unique symbol = Symbol('jobs.liveDecision');

const TICKET = /^[A-Z][A-Z0-9]+-\d+$/;
const SYSTEM_LABEL: Readonly<Record<LiveSystem, string>> = { aws: 'AWS', itsm: 'ITSM' };

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
};

/**
 * The ticket of a live action: from the calling chat's handoff (`handoff`, any role) or a Jira key (`ticket`). An unknown handoff, or one for another
 * ticket than the one named, is refused. Returns {} when neither is given.
 */
export function contractOf(input: Record<string, unknown>, deps: LmToolDeps): { key?: string; handoff?: string } | string {
  const handoff = str(input, 'handoff');
  const ticket = str(input, 'ticket')?.toUpperCase();
  if (ticket && !TICKET.test(ticket)) return `"${ticket.slice(0, 40)}" is not a Jira key (like ABC-123).`;
  if (!handoff) return ticket ? { key: ticket } : {};
  const h = deps.handoffInfo?.(handoff);
  if (!h) return `No handoff ${handoff.slice(0, 40)} is known in this window. Pass the handoff id from the first message, or the ticket key.`;
  if (ticket && ticket !== h.ticket.toUpperCase()) return `The handoff ${handoff} is for ${h.ticket}, not ${ticket}. Nothing was done.`;
  return { key: h.ticket.toUpperCase(), handoff };
}

/** The identity of one exact action: its system, its ticket (or record) and its words, whitespace-normalised. */
export function liveActionHash(system: LiveSystem, key: string, action: string): string {
  return createHash('sha256').update(`${system}\n${key.trim().toUpperCase()}\n${action.replace(/\s+/g, ' ').trim()}`).digest('hex');
}

type LiveState = 'pending' | 'approved' | 'refused' | 'changed';

interface LiveRecord {
  hash: string;
  gateId: string;
  runId: string;
  key: string;
  state: LiveState;
  /** When it was raised (pending) or answered. */
  at: number;
  instructions?: string;
  /** The person's answer, once given (the gate's own promise). */
  answer?: Promise<GateAnswer>;
}

/**
 * The person's answers to live-action gates, by action hash. An approval is spent by ONE call of that exact action and lapses after
 * LIVE_APPROVAL_MINUTES; a refusal or a change request stands for the same time (the identical call is told again, never re-asked).
 */
export class LiveApprovals {
  private readonly items = new Map<string, LiveRecord>();

  constructor(
    readonly registry: GateRegistry,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = LIVE_APPROVAL_MINUTES * 60_000,
  ) {
    registry.subscribe({
      onClose: (g, a) => {
        if (g.step !== 'live') return;
        for (const r of this.items.values()) {
          if (r.gateId !== g.gateId) continue;
          r.state = a.action === 'approve' ? 'approved' : a.action === 'revise' ? 'changed' : 'refused';
          r.at = this.now();
          if (a.action === 'revise') r.instructions = a.instructions;
        }
      },
    });
  }

  /** The record of this action, when it still stands. A pending one whose gate is gone (the window's registry lost it) is forgotten. */
  lookup(hash: string): Readonly<LiveRecord> | undefined {
    const r = this.items.get(hash);
    if (!r) return undefined;
    const lapsed = r.state === 'pending' ? !this.registry.pending().some((g) => g.gateId === r.gateId) : this.now() - r.at > this.ttlMs;
    if (lapsed) {
      this.items.delete(hash);
      return undefined;
    }
    return { ...r };
  }

  track(hash: string, gate: Pick<PendingGate, 'gateId' | 'runId' | 'key'>, answer?: Promise<GateAnswer>): void {
    this.items.set(hash, { hash, gateId: gate.gateId, runId: gate.runId, key: gate.key, state: 'pending', at: this.now(), ...(answer ? { answer } : {}) });
  }

  /** Spends the approval of this action: true once, then never again. */
  consume(hash: string): boolean {
    if (this.lookup(hash)?.state !== 'approved') return false;
    this.items.delete(hash);
    return true;
  }
}

const approvalsByRegistry = new WeakMap<GateRegistry, LiveApprovals>();

/** The live approvals of a gate registry (one per registry, so the window's and a test's never mix). */
export function liveApprovals(registry: GateRegistry): LiveApprovals {
  let a = approvalsByRegistry.get(registry);
  if (!a) {
    a = new LiveApprovals(registry);
    approvalsByRegistry.set(registry, a);
  }
  return a;
}

const approvalsOf = (deps: LmToolDeps): LiveApprovals => deps.liveApprovals ?? liveApprovals(deps.gates ?? gateRegistry());

function waitingText(r: Pick<LiveRecord, 'runId' | 'gateId'>): string {
  return `Not done: this action is still waiting for the person (runId ${r.runId}, gateId ${r.gateId}, under Needs you in the cockpit). Ask them with the option picker (Approve this action / Refuse / Change it), answer the gate with jobsAnswerGate, then call this tool again with the same input. Nothing was done.`;
}

/** The live check's decision on one call of a live tool. Never throws: an error is a question for the person. */
/** True when the rule that holds this always-ask question is switched to Warn. Each rule is asked by its own id (the registry's sites). */
function alwaysAskWarned(why: string, rule: 'prod-always-to-person' | 'itsm-create-asks' | undefined): boolean {
  return rule === 'itsm-create-asks' ? hardlines.check('itsm-create-asks', why) === 'warn' : hardlines.check('prod-always-to-person', why) === 'warn';
}

export async function liveDecision(def: LmToolDef, input: Record<string, unknown>, deps: LmToolDeps): Promise<LiveDecision> {
  const live = def.live!;
  let subject: string | LiveSubject;
  try {
    subject = await live.describe(input, deps);
  } catch (err) {
    return { kind: 'refuse', text: `Nothing was done: J.O.B.S could not prepare the check (${err instanceof Error ? err.message : String(err)}).` };
  }
  if (typeof subject === 'string') return { kind: 'refuse', text: subject };
  const filed = (subject.key ?? subject.item)?.trim().toUpperCase();
  if (!filed) return { kind: 'refuse', text: 'Nothing was done: name the ticket (or the handoff) this action belongs to, so the person can be asked about it.' };
  const hash = liveActionHash(live.system, filed, subject.action);
  // The person already answered this exact action: their answer stands (the check is not asked again).
  const prior = approvalsOf(deps).lookup(hash);
  if (prior?.state === 'approved') return { kind: 'run', approval: hash };
  if (prior?.state === 'refused') return { kind: 'refuse', text: `The person refused this action (gate ${prior.gateId}). Nothing was done. Do not retry it as it is, and do not reach the same result another way.` };
  if (prior?.state === 'changed') return { kind: 'refuse', text: `The person asked to change this action (gate ${prior.gateId}): ${prior.instructions ?? ''}\nNothing was done. Change it as they asked and call the tool again (a changed action is checked again).` };
  if (prior?.state === 'pending') return { kind: 'refuse', text: waitingText(prior) };
  // The AWS allow-list runs BEFORE the live check (a hardline RULE, `aws-allow-list`): an unlisted change goes to the person under Needs you, nothing else is asked.
  if (subject.notAllowed && hardlines.check('aws-allow-list', subject.notAllowed) === 'refuse') {
    try {
      return { kind: 'ask', card: await live.card(input, deps, subject.notAllowed), concern: subject.notAllowed, ask: { hash, key: filed, system: live.system, action: subject.action } };
    } catch (err) {
      return { kind: 'refuse', text: `Nothing was done: what to show the person could not be prepared (${err instanceof Error ? err.message : String(err)}).` };
    }
  }
  let check: LiveCheckResult;
  try {
    check = deps.liveCheck
      ? await deps.liveCheck({ system: live.system, key: subject.key, handoff: subject.handoff, action: subject.action, why: subject.why })
      : { verdict: 'ask-human', reason: 'The live check (the Planner) is not available in this window. The person decides.', development: false };
  } catch (err) {
    const reason = `The live check failed (${err instanceof Error ? err.message : String(err)}). The person decides.`;
    check = { verdict: 'ask-human', reason, development: false };
  }
  if (check.verdict === 'refuse') return { kind: 'refuse', text: `Refused by the live check:\n${check.reason}\nNothing was done. A refusal is final unless the plan or the action changes; do not retry it as it is.` };
  const byPerson = input.confirmedByPerson === true;
  // `prod-always-to-person` is a hardline RULE: Enforce by default (alwaysAsk holds it for the person); Warn lets an approved change run, with an amber line.
  if (check.verdict === 'approve' && !byPerson && (!subject.alwaysAsk || alwaysAskWarned(subject.alwaysAsk, subject.alwaysAskRule))) return { kind: 'run', check };
  const always = subject.alwaysAsk ? `\n${subject.alwaysAsk}` : '';
  const concern = check.verdict === 'approve' ? `${check.reason}${subject.alwaysAsk ? always : '\nThe check approved it; the agent asked for your confirmation too.'}` : `${check.reason}${always}`;
  try {
    return { kind: 'ask', card: await live.card(input, deps, concern), concern, ask: { hash, key: filed, system: live.system, action: subject.action } };
  } catch (err) {
    return { kind: 'refuse', text: `Nothing was done: what to show the person could not be prepared (${err instanceof Error ? err.message : String(err)}).` };
  }
}

/** `input` with the host's decision attached (register.ts, after `prepareInvocation`). Always set, so a decision can never come from the model. */
export function withLiveDecision(input: Record<string, unknown>, d: LiveDecision | undefined): Record<string, unknown> {
  const out: Record<string, unknown> & { [LIVE_DECISION]?: LiveDecision } = { ...input };
  delete out[LIVE_DECISION];
  if (d) out[LIVE_DECISION] = d;
  return out;
}

/** The start of what the agent is told when the person must decide. */
export const NEEDS_THE_PERSON = 'Not done: the live check asks the person to decide this one.';

interface RaiseHost {
  approvals: LiveApprovals;
  needsYou?: ((key: string, text: string) => void) | undefined;
  trace: (line: string) => void;
}

/** Registers the live-action gate for one action, tracks it, and notifies the person once. */
function raise(ask: LiveAsk, card: { title: string; message: string }, host: RaiseHost, who: string): { gate: PendingGate; answer: Promise<GateAnswer> } {
  const sys = SYSTEM_LABEL[ask.system];
  const action = oneLine(ask.action, 300);
  const opened = host.approvals.registry.register({
    runId: `live-${ask.hash.slice(0, 12)}`,
    step: 'live',
    repos: [{ repo: sys, files: [] }],
    key: ask.key,
    title: `${sys} action needs you: ${action}`,
    message: `${card.title}\n\n${card.message}`,
  });
  host.approvals.track(ask.hash, opened.gate, opened.answer);
  host.trace(`[jobs-live-check] ${who}: ${ask.key} needs the person (gate ${opened.gate.gateId}): ${action}`);
  host.needsYou?.(ask.key, `${ask.key}: ${who === 'J.O.B.S' ? 'J.O.B.S wants' : 'an agent wants'} to take a live ${sys} action and needs your choice: ${oneLine(ask.action, 140)}`);
  return opened;
}

/** Raises the live-action gate (once per pending action) and says what the agent does next. */
function raiseLiveGate(def: LmToolDef, d: Extract<LiveDecision, { kind: 'ask' }>, deps: LmToolDeps): string {
  const approvals = approvalsOf(deps);
  const pending = approvals.lookup(d.ask.hash);
  if (pending?.state === 'pending') return waitingText(pending);
  const action = oneLine(d.ask.action, 300);
  const opened = raise(d.ask, d.card, { approvals, needsYou: deps.liveNeedsYou, trace: deps.trace }, def.name);
  const { runId, gateId } = opened.gate;
  return [
    NEEDS_THE_PERSON,
    `The check: ${d.concern}`,
    `J.O.B.S raised it under Needs you in the cockpit (runId: ${runId}, gateId: ${gateId}). Ask the person with the option picker, offering "Approve this action", "Refuse" and "Change it", and show them exactly: ${action}`,
    `Then answer the gate with jobsAnswerGate (runId ${runId}, gateId ${gateId}: approve, decline, or revise with what to change) and call this tool again with the SAME input: it runs once if approved, within ${LIVE_APPROVAL_MINUTES} minutes. The person may also answer in the cockpit. Nothing was done yet.`,
  ].join('\n');
}

/** In `invokeGuarded`, before a live tool acts: undefined to act, else the text to return instead. */
export async function liveGateRun(def: LmToolDef, input: Record<string, unknown>, deps: LmToolDeps): Promise<string | undefined> {
  const d = (input as { [LIVE_DECISION]?: LiveDecision })[LIVE_DECISION] ?? (await liveDecision(def, input, deps));
  if (d.kind === 'refuse') return d.text;
  if (d.kind === 'ask') return raiseLiveGate(def, d, deps);
  if (d.approval !== undefined) {
    if (!approvalsOf(deps).consume(d.approval)) return `Not done: the person's approval of this action was already used or has lapsed (an approval runs the exact action once, within ${LIVE_APPROVAL_MINUTES} minutes). Call the tool again to ask again.`;
    deps.trace(`[jobs-live-check] ${def.name}: runs on the person's approval`);
  }
  return undefined;
}

// ---- the same gate for what J.O.B.S does ON ITS OWN outside a tool call: an ITSM lifecycle step set to autonomous. The person's
// own click, or their yes on a consent card, is the authority and never comes here. GitHub review posts and Jira status moves stay deterministic
// (their consent cards, the person's clicks, the autonomy switches): no live check.

/** One action J.O.B.S is about to take on its own. */
export interface LiveGateRequest {
  system: LiveSystem;
  /** The Jira ticket it belongs to (the contract of the Planner in development). */
  key?: string | undefined;
  /** What the question is filed under when there is no ticket (an ITSM record number). */
  item?: string | undefined;
  /** The exact action, in words: what is checked, and what an approval is for. */
  action: string;
  /** Why J.O.B.S wants to take it: the facts it acts on. */
  why: string;
  /** What the person is shown when the check asks for them (the check's view comes in as `concern`). */
  card(concern: string): { title: string; message: string } | Promise<{ title: string; message: string }>;
}

export type LiveGateOutcome =
  | { kind: 'run'; by: 'check' | 'person'; check?: LiveCheckResult }
  | { kind: 'refuse'; reason: string }
  /** The person decides on a Needs you gate. `settled` resolves with their answer; `take()` spends an approval (true once). */
  | { kind: 'wait'; text: string; gateId: string; runId: string; settled: Promise<GateAnswer>; take(): boolean };

export interface LiveGateHost extends RaiseHost {
  check?: ((input: LiveCheckInput) => Promise<LiveCheckResult>) | undefined;
}

let hostNow: LiveGateHost | undefined;

/** The window's host (register.ts sets it with the live check); none set: the window's approvals and no check (every action asks the person). */
export function liveGateHost(): LiveGateHost {
  return hostNow ?? { approvals: liveApprovals(gateRegistry()), trace: (l) => console.log(l) };
}

export function setLiveGateHost(h: LiveGateHost | undefined): void {
  hostNow = h;
}

function waitOutcome(r: Pick<LiveRecord, 'hash' | 'gateId' | 'runId'>, settled: Promise<GateAnswer>, approvals: LiveApprovals, text: string): LiveGateOutcome {
  return { kind: 'wait', text, gateId: r.gateId, runId: r.runId, settled, take: () => approvals.consume(r.hash) };
}

/** The gate for an action J.O.B.S takes on its own. Never throws: an error is a question for the person. */
export async function liveGateFor(req: LiveGateRequest, host: LiveGateHost = liveGateHost()): Promise<LiveGateOutcome> {
  const filed = (req.key ?? req.item)?.trim().toUpperCase();
  if (!filed) return { kind: 'refuse', reason: 'no ticket or item to ask the person about' };
  const hash = liveActionHash(req.system, filed, req.action);
  const { approvals } = host;
  const prior = approvals.lookup(hash);
  if (prior?.state === 'approved') return approvals.consume(hash) ? { kind: 'run', by: 'person' } : { kind: 'refuse', reason: 'the approval was already used' };
  if (prior?.state === 'refused') return { kind: 'refuse', reason: `the person refused it (gate ${prior.gateId})` };
  if (prior?.state === 'changed') return { kind: 'refuse', reason: `the person asked to change it (gate ${prior.gateId}): ${prior.instructions ?? ''}` };
  if (prior?.state === 'pending' && prior.answer) return waitOutcome(prior, prior.answer, approvals, `Waiting for your choice in Needs you (gate ${prior.gateId}).`);
  let check: LiveCheckResult;
  try {
    check = host.check
      ? await host.check({ system: req.system, key: req.key, action: req.action, why: req.why })
      : { verdict: 'ask-human', reason: 'The live check is not available in this window. The person decides.', development: false };
  } catch (err) {
    const reason = `The live check failed (${err instanceof Error ? err.message : String(err)}). The person decides.`;
    check = { verdict: 'ask-human', reason, development: false };
  }
  if (check.verdict === 'refuse') return { kind: 'refuse', reason: check.reason };
  if (check.verdict === 'approve') return { kind: 'run', by: 'check', check };
  let card: { title: string; message: string };
  try {
    card = await req.card(check.reason);
  } catch (err) {
    return { kind: 'refuse', reason: `what to show the person could not be prepared (${err instanceof Error ? err.message : String(err)})` };
  }
  const opened = raise({ hash, key: filed, system: req.system, action: req.action }, card, host, 'J.O.B.S');
  return waitOutcome({ hash, gateId: opened.gate.gateId, runId: opened.gate.runId }, opened.answer, approvals, `Waiting for your choice in Needs you (gate ${opened.gate.gateId}). The check: ${check.reason}`);
}

/** What an answer to a live gate means for the action: run (the approval is spent), or not, with why. */
export function settledReason(a: GateAnswer): string | undefined {
  if (a.action === 'approve') return undefined;
  return a.action === 'revise' ? `the person asked to change it: ${a.instructions}` : 'the person refused it';
}

/** A canonical form of a tool input (keys sorted at every level), so `prepareInvocation` and `invoke` find the same entry. */
export function stableKey(tool: string, input: unknown): string {
  const norm = (v: unknown): unknown => (Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])])) : v);
  return `${tool}\u0000${JSON.stringify(norm(input))}`;
}

/** The decisions `prepareInvocation` made, waiting for their `invoke` (one that never comes: its entry expires). */
export class LiveMemo {
  private readonly items = new Map<string, { d: LiveDecision; at: number }>();
  constructor(private readonly ttlMs = 15 * 60_000, private readonly now: () => number = Date.now) {}

  put(tool: string, input: unknown, d: LiveDecision): void {
    const t = this.now();
    for (const [k, v] of this.items) if (t - v.at > this.ttlMs) this.items.delete(k);
    this.items.set(stableKey(tool, input), { d, at: t });
  }

  /** The decision for this very call, once. */
  take(tool: string, input: unknown): LiveDecision | undefined {
    const k = stableKey(tool, input);
    const v = this.items.get(k);
    this.items.delete(k);
    return v && this.now() - v.at <= this.ttlMs ? v.d : undefined;
  }
}

// ---- the same decision for a tool call J.O.B.S makes ITSELF, from the Developer slot's validated `actions[]`. The model never calls the tool: J.O.B.S does, and only
// through the tool's own live path: the AWS allow-list (empty by default, so it asks the person), then the Planner check, prod always to the person, ITSM through its consent. This is
// `liveDecision` (the one decision both the tool call and this use) with its answer typed.

/** The outcome of the live path for one action. `settled` resolves with the person's answer; `take()` spends their approval (true once). */
export type ToolGateOutcome =
  | { kind: 'run'; by: 'check' | 'person' }
  | { kind: 'refuse'; reason: string }
  | { kind: 'wait'; text: string; gateId: string; runId: string; settled: Promise<GateAnswer>; take(): boolean };

export async function liveGateOutcome(def: LmToolDef, input: Record<string, unknown>, deps: LmToolDeps): Promise<ToolGateOutcome> {
  const d = await liveDecision(def, input, deps);
  if (d.kind === 'refuse') return { kind: 'refuse', reason: d.text };
  const approvals = approvalsOf(deps);
  if (d.kind === 'run') {
    if (d.approval === undefined) return { kind: 'run', by: 'check' };
    return approvals.consume(d.approval) ? { kind: 'run', by: 'person' } : { kind: 'refuse', reason: "the person's approval of this action was already used or has lapsed" };
  }
  const prior = approvals.lookup(d.ask.hash);
  if (prior?.state === 'pending' && prior.answer) {
    const hash = d.ask.hash;
    return { kind: 'wait', text: `Waiting for your choice in Needs you (gate ${prior.gateId}).`, gateId: prior.gateId, runId: prior.runId, settled: prior.answer, take: () => approvals.consume(hash) };
  }
  const opened = raise(d.ask, d.card, { approvals, needsYou: deps.liveNeedsYou, trace: deps.trace }, 'J.O.B.S');
  const hash = d.ask.hash;
  return { kind: 'wait', text: `Waiting for your choice in Needs you (gate ${opened.gate.gateId}). The check: ${d.concern}`, gateId: opened.gate.gateId, runId: opened.gate.runId, settled: opened.answer, take: () => approvals.consume(hash) };
}
