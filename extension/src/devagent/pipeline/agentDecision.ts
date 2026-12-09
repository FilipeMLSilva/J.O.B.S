//
// Pure: the model is a port (models/ask.ts RoleAsk). The decisions are traced, so a later RLCD step can learn from them.

import type { RoleAsk } from '../../models/ask.js';

export interface ChoiceOption {
  /** The name the answer must use, exactly. */
  name: string;
  /** What speaks for it (J.O.B.S's evidence). */
  evidence: readonly string[];
}

export interface ChoiceQuestion {
  key: string;
  question: string;
  options: readonly ChoiceOption[];
  /** Several options may be picked (repositories). */
  many: boolean;
  ticket?: { title: string; description: string };
}

export type AgentDecision = { kind: 'pick'; picks: string[]; why: string; tries: number } | { kind: 'human'; why: string; tries: number };

export const DECIDE_TRIES = 3;

/** Reads one answer: the picks (only option names; one unless `many`), "the person decides", or what is wrong with it. */
export function parseDecision(text: string, q: Pick<ChoiceQuestion, 'options' | 'many'>): { picks: string[]; why: string } | { human: string } | { invalid: string } {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return { invalid: 'the answer was not one JSON object' };
  let v: unknown;
  try {
    v = JSON.parse(m[0]);
  } catch {
    return { invalid: 'the answer was not valid JSON' };
  }
  const o = (v ?? {}) as { pick?: unknown; human?: unknown; why?: unknown };
  const why = typeof o.why === 'string' ? o.why.trim().slice(0, 300) : '';
  if (o.human === true) return { human: why || 'the evidence does not settle it' };
  const raw = Array.isArray(o.pick) ? o.pick.filter((p): p is string => typeof p === 'string').map((p) => p.trim()) : [];
  if (raw.length === 0) return { invalid: 'no option was picked' };
  const names = q.options.map((x) => x.name);
  const unknown = raw.filter((p) => !names.includes(p));
  if (unknown.length) return { invalid: `${unknown.join(', ')} is not one of the options (${names.join(', ')})` };
  const picks = [...new Set(raw)];
  if (!q.many && picks.length > 1) return { invalid: 'only one option may be picked' };
  return { picks, why: why || 'the evidence points to it' };
}

/** Asks the model up to `tries` times. Never throws: a model that cannot answer leaves the decision to the person. */
export async function decideChoice(ask: RoleAsk, q: ChoiceQuestion, opts: { tries?: number; trace?: (line: string) => void } = {}): Promise<AgentDecision> {
  const tries = opts.tries ?? DECIDE_TRIES;
  const trace = opts.trace ?? (() => undefined);
  const options = q.options.map((o) => `- ${o.name}${o.evidence.length ? `: ${o.evidence.join('; ')}` : ': no evidence'}`).join('\n');
  const ticket = q.ticket ? `${q.key}: ${q.ticket.title}\n\n${q.ticket.description}`.slice(0, 6000) : q.key;
  let note = '';
  let last = 'the model did not answer';
  for (let n = 1; n <= tries; n++) {
    const a = await ask
      .ask('decide-choice', { ATTEMPT_NOTE: note, TICKET_BLOCK: ticket, QUESTION_BLOCK: `${q.question}\nmany: ${q.many ? 'yes' : 'no'}`, OPTIONS_BLOCK: options })
      .catch((err: unknown) => ({ ok: false as const, status: 'error', message: err instanceof Error ? err.message : String(err) }));
    if (!a.ok) {
      last = a.message;
      trace(`[jobs-decide] ${q.key}: try ${n} of ${tries}: the model did not answer (${a.message.slice(0, 120)})`);
      note = `Try ${n + 1} of ${tries}.`;
      continue;
    }
    const d = parseDecision(a.text, q);
    if ('picks' in d) {
      trace(`[jobs-decide] ${q.key}: the agent picked ${d.picks.join(', ')} (try ${n} of ${tries}): ${d.why}`);
      return { kind: 'pick', picks: d.picks, why: d.why, tries: n };
    }
    if ('human' in d) {
      last = d.human;
      trace(`[jobs-decide] ${q.key}: try ${n} of ${tries}: the agent says the person must decide (${d.human})`);
      note = `Try ${n + 1} of ${tries}. Your last answer said the person must decide (${d.human}). Look at the evidence again; if it still cannot settle it, say so again.`;
      continue;
    }
    last = d.invalid;
    trace(`[jobs-decide] ${q.key}: try ${n} of ${tries}: the answer could not be used (${d.invalid})`);
    note = `Try ${n + 1} of ${tries}. Your last answer could not be used: ${d.invalid}. Use the option names exactly as written.`;
  }
  trace(`[jobs-decide] ${q.key}: left to the person after ${tries} tries (${last})`);
  return { kind: 'human', why: last, tries };
}

/** The window's decider (the cockpit sets it: it has the model and the ticket). Undefined until then: every choice is asked. */
export type ChoiceDecider = (q: ChoiceQuestion) => Promise<AgentDecision>;
let decider: ChoiceDecider | undefined;
export function setChoiceDecider(d: ChoiceDecider | undefined): void {
  decider = d;
}
export function choiceDecider(): ChoiceDecider | undefined {
  return decider;
}
