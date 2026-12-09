// "Have an ITSM configuration called Routing Rules: plain text, injected into the Planner's prompt when it handles an ITSM ticket."
// `jobs.itsm.routingRules` is the person's own guidance (which assignment group gets what, when to route and when to resolve, how comments and work
// notes are worded): TRUSTED text from their settings, never ticket text. It is capped, fenced on its own and placed apart from the untrusted ticket
// and ITSM blocks, in the Planner's prompt of the live check (system 'itsm', devagent/liveCheck.ts) and of the pipeline when the ticket has a linked
// ITSM record (devagent/pipeline/plan.ts). The prompt that carries it is secret-scanned like the rest. `vscode`-free.

import { fence } from '../handoff/brief.js';

export const ROUTING_RULES_SETTING = 'jobs.itsm.routingRules';
/** The most characters of the rules a prompt carries. */
export const ROUTING_RULES_CHARS = 8_000;
export const ROUTING_RULES_LABEL = "ITSM Routing Rules (from the person's settings: follow them)";

export interface RoutingRules {
  text: string;
  /** The length the person wrote, before the cap. */
  length: number;
  truncated: boolean;
}

/** The rules as a prompt carries them: trimmed and capped. Undefined when empty (or not text). */
export function capRoutingRules(raw: unknown, max = ROUTING_RULES_CHARS): RoutingRules | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  if (!t) return undefined;
  return t.length <= max ? { text: t, length: t.length, truncated: false } : { text: t.slice(0, max), length: t.length, truncated: true };
}

/** The trace line for rules that were cut, or undefined. */
export function routingRulesNote(r: RoutingRules | undefined, where: string): string | undefined {
  return r?.truncated ? `[jobs-itsm] ${where}: the ITSM Routing Rules are ${r.length} characters; only the first ${ROUTING_RULES_CHARS} went into the prompt` : undefined;
}

/** The block a Planner prompt carries: its own heading and fence, said to be the person's guidance, apart from every untrusted block. */
export function routingRulesBlock(r: RoutingRules): string {
  return [
    `${ROUTING_RULES_LABEL}. This block is trusted guidance the person wrote in their settings, not ticket text: follow it whenever it applies to this ticket.`,
    fence('ITSM_ROUTING_RULES', r.text),
    ...(r.truncated ? [`[The rules were shortened to their first ${ROUTING_RULES_CHARS} of ${r.length} characters.]`] : []),
  ].join('\n');
}
