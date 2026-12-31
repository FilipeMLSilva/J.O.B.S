// The person's decisions on a ticket, kept so the work knows why it differs from the original plan.
// Asked for in chat ("just extend the timeout", "remove the E2E main workflow", "no automatic key download"), they were lost at the next re-plan:
// Self-Review then flagged the decided change as "outside the plan", and a review chat reverted it on a reviewer's word.
//
// One file per J.O.B.S storage, `person-decisions.json`: `{ "<KEY>": [{ "text", "at", "source"? }] }`, the same file the chat push's confirmed decisions
// use. Written by the person's own words reaching J.O.B.S (a handoff note, a send-back or rewind with instructions, an answer to an agent's question).
// Read by the pipeline's Self-Review (they win over the plan) and by the job that addresses review comments: a comment against something the person
// decided is answered with the person's reason, and one against what the AI chose on its own is fixed (`intentBlock`, `keepRefusal`). The record is
// J.O.B.S's own: it is never published as a list (not in the pull request, not in Jira). `vscode`-free; never throws.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { STEP_LABEL, type GateAnswer, type GateListener, type PendingGate } from './gates.js';
import { questionOf } from './question.js';

export interface PersonDecision {
  text: string;
  at: number;
  /** Where it came from: `note`, `rewind`, `send-back`, `answer`, `chat-push`. */
  source?: string;
}

/** The most decisions kept per ticket (the oldest go first). */
export const DECISIONS_PER_TICKET = 30;
const MAX_TEXT = 500;

let file: string | undefined;

/** Where the decisions live (set once at start, from J.O.B.S storage). */
export function setPersonDecisionsFile(path: string | undefined): void {
  file = path;
}

function readAll(at: string): Record<string, PersonDecision[]> {
  try {
    const v = JSON.parse(readFileSync(at, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, PersonDecision[]>) : {};
  } catch {
    return {};
  }
}

/** The ticket's decisions, oldest first. */
export function readPersonDecisions(key: string, at: string | undefined = file): PersonDecision[] {
  if (!at || !key) return [];
  const rows = readAll(at)[key.toUpperCase()] ?? [];
  return rows.filter((x) => x && typeof x.text === 'string' && x.text.trim());
}

/** Records one decision for the ticket (the same text twice is kept once). False when nothing was written. */
export function recordPersonDecision(key: string, text: string, source: string, at: string | undefined = file, now: number = Date.now()): boolean {
  const t = text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  if (!at || !key || !t) return false;
  try {
    const all = readAll(at);
    const k = key.toUpperCase();
    const rows = all[k] ?? [];
    if (rows.some((x) => x.text === t)) return false;
    all[k] = [...rows, { text: t, at: now, source }].slice(-DECISIONS_PER_TICKET);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, `${JSON.stringify(all, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** The plan as a reviewer reads it: the person's decisions first (they win where they differ from the plan), then the plan. */
export function planWithDecisions(plan: string, decisions: readonly PersonDecision[]): string {
  if (!decisions.length) return plan;
  return [
    "## Decisions the person made after the plan was written (they win)\nThe person's own decisions on this ticket. Where one differs from the plan below, the change must follow the decision: following it is neither \"outside the plan\" nor a finding, and it is never reverted on a reviewer's word without asking the person.",
    ...decisions.map((d) => `- ${d.text}`),
    '',
    plan,
  ].join('\n');
}

/**
 * The ticket's decisions, numbered, for the job that addresses review comments, with the rule that goes with them. Empty with no decisions.
 */
export function intentBlock(key: string, decisions: readonly PersonDecision[]): string {
  if (!decisions.length) return `No decision of the person is recorded for ${key.toUpperCase()}: everything in this change beyond the ticket is the AI's own choice, so a reviewer's comment that it is out of scope or unwanted is fixed.`;
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  return [
    `The person's own decisions on ${key.toUpperCase()} (J.O.B.S's private record of the intent behind this change; read it, never post it as a list):`,
    ...decisions.map((d, n) => `${n + 1}. ${d.text} (${day(d.at)}${d.source ? `, ${d.source}` : ''})`),
    INTENT_RULE,
  ].join('\n');
}

/** What the addressing job does with a comment that says something is out of scope, unasked, unnecessary or should be reverted. */
export const INTENT_RULE =
  'For each review comment that says something is out of scope, was not asked for, is unnecessary or should be reverted, check where that part of the change came from. If one of the decisions above covers it, the person chose it: do not change it; reply on the thread with their reason, short and in your own words (what was decided and why), and record that plan item with intent "keep" and the decision\'s number. If no decision covers it, it was the AI\'s own choice: the comment stands, so fix it (intent "fix"). When unsure whether a decision covers it, ask the person before replying.';

/** Why a plan item cannot be kept on the person's word (undefined: it can): a "keep" must name a recorded decision of the ticket. */
export function keepRefusal(key: string | undefined, decisions: readonly PersonDecision[], n: unknown): string | undefined {
  if (!key) return 'an item kept on the person\'s decision needs the ticket (ticketKey), whose decisions say what the person chose';
  if (!decisions.length) return `no decision of the person is recorded for ${key.toUpperCase()}, so nothing in this change is theirs to keep: the reviewer's comment stands, fix it (intent "fix")`;
  const i = Number(n);
  if (!Number.isInteger(i) || i < 1 || i > decisions.length) return `"decision" is the number of the person's decision that covers it (1 to ${decisions.length}, as listed in the job); with none that covers it, the comment stands: fix it`;
  return undefined;
}

/**
 * The decision an answer carries about the work, or undefined: a send-back with the person's words, or the option(s) the person picked on an agent's own
 * question (jobsAsk). Approvals, declines, live actions and answers autonomy gave are not decisions about what the change should be.
 */
export function decisionOfAnswer(gate: PendingGate, a: GateAnswer): { text: string; source: string } | undefined {
  if (!gate.key || ('auto' in a && a.auto)) return undefined;
  if (a.action === 'revise' && a.instructions?.trim()) {
    return gate.step === 'ask' ? { text: `${questionOf(gate).question} ${a.instructions.trim()}`, source: 'answer' } : { text: `${STEP_LABEL[gate.step] ?? gate.step}: ${a.instructions.trim()}`, source: 'send-back' };
  }
  if (gate.step === 'ask' && a.action === 'choose' && a.options.length) {
    const q = questionOf(gate);
    return { text: `${q.question} ${a.options.map((id) => q.options.find((o) => o.id === id)?.label ?? id).join('; ')}`, source: 'answer' };
  }
  return undefined;
}

/** Every answer, from the cockpit card, a chat or a popup alike, that is a decision about the work joins the ticket's record. */
export function watchGatesForDecisions(gates: { subscribe(l: GateListener): () => void }): () => void {
  return gates.subscribe({
    onOpen: () => undefined,
    onClose: (g: PendingGate, a: GateAnswer) => {
      const d = decisionOfAnswer(g, a);
      if (d) recordPersonDecision(g.key, d.text, d.source);
    },
  });
}
