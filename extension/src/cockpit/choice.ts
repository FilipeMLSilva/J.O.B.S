//

import type { PendingGate } from '../devagent/pipeline/gates.js';
import { questionOf, type Question, type QuestionOption } from '../devagent/pipeline/question.js';
import { disputePickData, gateRefData } from './gateApprove.js';
import type { Tone } from '../queue/states.js';

export interface ChoiceOption {
  /** Unique on the card. */
  id: string;
  label: string;
  does?: string;
  recommended?: boolean;
  /** The act Apply posts, with its data (the same act a button used to post). */
  act: string;
  data?: string;
  /** A checklist that goes with this option: Apply sends the checked ids with it. */
  items?: { id: string; label: string; checked: boolean }[];
  /** The answer needs the person's own words: a box opens under the option and Apply sends what is written in it with `act`. */
  words?: boolean;
  disabled?: boolean;
  tone?: Tone;
}

export interface ChoiceView {
  select: 'one' | 'many';
  /** The question, when the card's text is the context (a J.O.B.S question). */
  question?: string;
  options: ChoiceOption[];
  /** The Apply button's label. */
  apply: string;
}

/** Acts that only move somewhere (a chat, a tab, a plan, a page): links under the options, never an answer. */
export const NAV_ACTS: ReadonlySet<string> = new Set(['chat-open', 'gate-chat', 'stop-chat', 'agent-open', 'plan-open', 'dc-chat', 'address-chat', 'open-jira', 'open-itsm', 'open-pr', 'open-pr-url', 'open-diff', 'open-scm', 'journal-open', 'group-open-urls', 'linked-prs']);
export const isNavAct = (act: string): boolean => NAV_ACTS.has(act) || act.startsWith('tab-');

/** Acts whose answer was typed in a box on the card: the words are said in the chat now. (The Done note, `life-edit`, keeps its own input: it is the note posted to Jira.) */
export const WORDS_ACTS: ReadonlySet<string> = new Set(['gate-revise', 'gate-replan', 'gate-other']);

/** The act a J.O.B.S question's Apply posts: `q-apply`, with [runId, gateId, optionId] (and the checked items appended by the page). */
export const Q_APPLY = 'q-apply';
/** The act of an option that needs the person's words: the chat opens with the question and the option. */
export const Q_WORDS = 'q-words';
/** The words
 * written in the option's own box, sent with [runId, gateId, optionId]. */
export const Q_SAY = 'q-say';

export const qOptionData = (g: { runId: string; gateId: string }, optionId: string): string => JSON.stringify([g.runId, g.gateId, optionId]);

/** [runId, gateId, optionId, items?] as the page posts it. Undefined: not one. */
export function parseQOption(data: string | undefined): { runId: string; gateId: string; option: string; items: string[] } | undefined {
  if (!data) return undefined;
  try {
    const v: unknown = JSON.parse(data);
    if (!Array.isArray(v) || v.length < 3 || ![v[0], v[1], v[2]].every((x) => typeof x === 'string' && x)) return undefined;
    const items = Array.isArray(v[3]) ? (v[3] as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 50) : [];
    return { runId: v[0] as string, gateId: v[1] as string, option: v[2] as string, items };
  } catch {
    return undefined;
  }
}

/** The act each kind of answer is carried out by: the handler the card's buttons always used, so a pick does what a click did. */
function actOf(q: Question, o: QuestionOption): Pick<ChoiceOption, 'act' | 'data' | 'words'> {
  const ref = { runId: q.runId, gateId: q.gateId };
  switch (o.answer.kind) {
    case 'words':
      return { act: Q_SAY, data: qOptionData(ref, o.id), words: true };
    case 'pick':
      return { act: 'gate-pick', data: disputePickData(ref, o.answer.verdict) };
    case 'agent':
      return { act: 'gate-agent', data: gateRefData(ref) };
    case 'proof':
      return { act: 'gate-proof', data: gateRefData(ref) };
    // Test manually: a terminal on the worktree; the question stays open
    case 'manual':
      return { act: 'gate-manual', data: gateRefData(ref) };
    case 'subset':
      return { act: Q_APPLY, data: qOptionData(ref, o.id) };
    case 'gate': {
      // An agent's question is answered through its own Apply (its Stop too), whatever item the card is on
      if (q.step === 'ask') return { act: Q_APPLY, data: qOptionData(ref, o.id) };
      const a = o.answer.answer;
      // Proceed anyway carries its accountability: it goes through Apply, which answers with the option's own answer
      if (a.action === 'approve' && a.accountable) return { act: Q_APPLY, data: qOptionData(ref, o.id) };
      if (a.action === 'approve') return { act: q.step === 'live' ? 'gate-agent' : 'gate-approve', data: gateRefData(ref) };
      if (a.action === 'decline') return { act: 'gate-refuse', data: gateRefData(ref) };
      if (a.action === 'recheck') return { act: 'gate-recheck', data: gateRefData(ref) };
      return { act: Q_APPLY, data: qOptionData(ref, o.id) };
    }
  }
}

/** The card's choice for a J.O.B.S question. An agent's checklist question (`many`) is one checklist: each option is an item. */
export function choiceOfQuestion(q: Question): ChoiceView {
  const options = q.options.map((o) => ({
    id: o.id,
    label: o.label,
    does: o.does,
    ...(o.recommended ? { recommended: true } : {}),
    ...(o.items?.length ? { items: o.items.map((x) => ({ ...x })) } : {}),
    ...actOf(q, o),
  }));
  return { select: q.select, question: q.question, options, apply: q.select === 'many' ? 'Apply the checked' : 'Apply' };
}

/** A pending gate as the cockpit holds it (the card's input may lack what the registry has). */
export function questionOfShown(g: Pick<PendingGate, 'step' | 'repos' | 'title'> & Partial<PendingGate>): Question | undefined {
  if (!g.gateId || !g.runId) return undefined;
  return questionOf({ gateId: g.gateId, runId: g.runId, key: g.key ?? '', step: g.step, repos: g.repos, title: g.title, message: g.message ?? '', openedAt: g.openedAt ?? 0, ...(g.dispute ? { dispute: g.dispute } : {}), ...(g.ask ? { ask: g.ask } : {}), ...(g.checklist?.length ? { checklist: g.checklist } : {}), ...(g.suggested ? { suggested: g.suggested } : {}) });
}

interface ButtonLike {
  id: string;
  label: string;
  primary?: boolean;
  data?: string;
  disabled?: boolean;
  title?: string;
  tone?: Tone;
  busy?: boolean;
}

/** A card's buttons as a choice (the answers) and links (where to go). The primary button is the recommended option. */
export function choiceOfButtons(buttons: readonly ButtonLike[]): { choice?: ChoiceView; links: ButtonLike[] } {
  const links: ButtonLike[] = [];
  const options: ChoiceOption[] = [];
  const seen = new Set<string>();
  for (const b of buttons) {
    if (isNavAct(b.id)) {
      links.push(b);
      continue;
    }
    const id = `${b.id}|${b.data ?? ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const words = WORDS_ACTS.has(b.id);
    options.push({
      id,
      label: b.label.replace(/[.…]+$/, ''),
      ...(b.title ? { does: b.title } : {}),
      ...(b.primary ? { recommended: true } : {}),
      act: b.id,
      ...(b.data !== undefined ? { data: b.data } : {}),
      ...(words ? { words: true } : {}),
      ...(b.disabled || b.busy ? { disabled: true } : {}),
      ...(b.tone ? { tone: b.tone } : {}),
    });
  }
  // The answers, then the one that stops, then the person's own words
  const rank = (o: ChoiceOption): number => (o.words ? 2 : o.act === 'gate-refuse' ? 1 : 0);
  options.sort((a, b) => rank(a) - rank(b));
  return options.length ? { choice: { select: 'one', options, apply: 'Apply' }, links } : { links };
}

/** The [act, data] of a words option made from a card's button (`choiceOfButtons`). */
export function parseWordsButton(data: string | undefined): { act: string; data: string } | undefined {
  if (!data) return undefined;
  try {
    const v: unknown = JSON.parse(data);
    return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' && WORDS_ACTS.has(v[0]) ? { act: v[0], data: v[1] } : undefined;
  } catch {
    return undefined;
  }
}
