//

import { gateOptions, SEND_BACK, type GateOption } from './gateOptions.js';
import { STEP_LABEL, type GateAnswer, type PendingGate } from './gates.js';

/** How an option is answered once picked. */
export type OptionAnswer =
  /** The registry is answered with this, at once. */
  | { kind: 'gate'; answer: GateAnswer }
  /** Only the checked items go on (approve-subset). `criteria`: the items are Validation's criteria, answered as `criteria`, not `repos`. */
  | { kind: 'subset'; criteria?: true }
  /** The person's own words are needed: the chat opens with the question and this option, and they say it there. */
  | { kind: 'words'; then: 'revise' | 'rewind' | 'other' }
  /** The agent decides from the evidence (which repository). */
  | { kind: 'agent' }
  /** Verified externally: the person records their proof first. */
  | { kind: 'proof' }
  /** Test manually: a terminal on the worktree; the question stays open. */
  | { kind: 'manual' }
  /** A dispute verdict (the person's tie-break teaches RLCD). */
  | { kind: 'pick'; verdict: 'fix_now' | 'follow_up' | 'disregard' };

export interface QuestionOption {
  id: string;
  label: string;
  /** What it does, in one line. */
  does: string;
  recommended?: boolean;
  /** A checklist that goes with this option (the repos of approve-subset), each checked or not to start with. */
  items?: { id: string; label: string; checked: boolean }[];
  answer: OptionAnswer;
}

export interface Question {
  gateId: string;
  runId: string;
  key: string;
  step: PendingGate['step'];
  kind: 'decision' | 'validation';
  /** What the person needs to know to decide. */
  context: string;
  /** The one question. */
  question: string;
  /** `one`: radio buttons; `many`: a checklist. */
  select: 'one' | 'many';
  options: QuestionOption[];
}

const VALIDATION_STEPS: ReadonlySet<string> = new Set(['validation', 'tests', 'docs']);

/** The two answers every agent question ends with (ids no agent option uses). */
export const ASK_STOP = 'jobs-stop';
export const ASK_OTHER = 'jobs-other';

const fromGateOption = (o: GateOption, n: number, repos: readonly string[], all: readonly GateOption[]): QuestionOption => {
  const lead = all.some((x) => x.recommended) ? o.recommended === true : n === 0;
  const base = { id: o.action === 'recheck' && o.label === 'Verified externally' ? 'proof' : o.action, label: o.label, does: o.does, ...(lead ? { recommended: true } : {}) };
  switch (o.action) {
    case 'approve-subset':
      return { ...base, items: repos.map((r) => ({ id: r, label: r, checked: true })), answer: { kind: 'subset' } };
    case 'revise':
      return { ...base, answer: { kind: 'words', then: 'revise' } };
    case 'rewind':
      return { ...base, answer: { kind: 'words', then: 'rewind' } };
    case 'recheck':
      return o.label === 'Verified externally' ? { ...base, answer: { kind: 'proof' } } : { ...base, id: 'recheck', answer: { kind: 'gate', answer: { action: 'recheck' } } };
    case 'decline':
      return { ...base, answer: { kind: 'gate', answer: { action: 'decline' } } };
    case 'manual':
      return { ...base, answer: { kind: 'manual' } };
    case 'proceed':
      return { ...base, answer: { kind: 'gate', answer: { action: 'approve', accountable: true } } };
    default:
      return { ...base, answer: { kind: 'gate', answer: { action: 'approve' } } };
  }
};

/** The question a pending gate puts to the person, with its options in the card's order. */
export function questionOf(g: PendingGate): Question {
  const head = { gateId: g.gateId, runId: g.runId, key: g.key, step: g.step };
  const repos = g.repos.map((r) => r.repo);
  if (g.step === 'ask' && g.ask) {
    const a = g.ask;
    return {
      ...head,
      kind: a.kind,
      context: a.context,
      question: a.question,
      select: a.select,
      options: [
        ...a.options.map((o) => ({ id: o.id, label: o.label, does: o.does, ...(o.recommended ? { recommended: true } : {}), answer: { kind: 'gate' as const, answer: { action: 'choose' as const, options: [o.id] } } })),
        // Every question ends with Stop and the person's own words, like the chat's option picker
        ...(a.purpose === 'refine-post' ? [] : [{ id: ASK_STOP, label: 'Stop', does: 'none of these: the agent stops here and says what it would do instead', answer: { kind: 'gate' as const, answer: { action: 'decline' as const, byPerson: true as const } } }]),
        { id: ASK_OTHER, label: a.purpose === 'refine-post' ? SEND_BACK : 'Something else', does: 'your own words, written in the box under it, go to the agent as your answer', answer: { kind: 'words' as const, then: 'revise' as const } },
      ],
    };
  }
  if (g.step === 'dispute' && g.dispute) {
    const d = g.dispute;
    const ordered = [...d.options].sort((a, b) => Number(b.id === d.proposed) - Number(a.id === d.proposed));
    return {
      ...head,
      kind: 'decision',
      context: [d.finding, d.reason ? `Suggested: ${d.reason}` : ''].filter(Boolean).join('\n\n'),
      question: g.title,
      select: 'one',
      options: [
        ...ordered.map((o) => ({ id: `pick:${o.id}`, label: o.label, does: o.note, ...(o.id === d.proposed ? { recommended: true } : {}), answer: { kind: 'pick' as const, verdict: o.id } })),
        { id: 'decline', label: 'Stop', does: 'the run stops here (Needs you); the edits stay in the worktree', answer: { kind: 'gate', answer: { action: 'decline', byPerson: true } } },
        { id: 'other', label: SEND_BACK, does: 'what you write in the box under it is what the writer does instead', answer: { kind: 'words', then: 'other' } },
      ],
    };
  }
  if (g.step === 'live') {
    return {
      ...head,
      kind: 'decision',
      context: g.message,
      question: g.title,
      select: 'one',
      options: [
        { id: 'approve', label: 'Approve this action', does: 'the agent may run exactly this, once', answer: { kind: 'gate', answer: { action: 'approve' } } },
        { id: 'decline', label: 'Refuse', does: 'it does not run; the agent is told', answer: { kind: 'gate', answer: { action: 'decline' } } },
        { id: 'revise', label: SEND_BACK, does: 'nothing runs; the agent changes it as you write in the box under it', answer: { kind: 'words', then: 'revise' } },
      ],
    };
  }
  if (g.step === 'repo') {
    return {
      ...head,
      kind: 'decision',
      context: g.message,
      question: g.title,
      select: 'one',
      options: [
        { id: 'approve-subset', label: 'Use the checked repositories', does: 'the run works in the repositories you check', recommended: true, items: g.repos.map((r, n) => ({ id: r.repo, label: r.files.length ? `${r.repo}: ${r.files.slice(0, 3).join('; ')}` : r.repo, checked: n === 0 })), answer: { kind: 'subset' } },
        { id: 'agent', label: 'Let the agent pick', does: 'the agent picks from the ticket and the evidence (up to 3 tries); if it cannot, the question stays with you', answer: { kind: 'agent' } },
        { id: 'decline', label: 'Stop', does: 'no repository is chosen; the run stops', answer: { kind: 'gate', answer: { action: 'decline' } } },
      ],
    };
  }
  if (g.step === 'validation' && g.checklist?.length) {
    //the criteria the tests proved come ticked; the person ticks what they validated
    const proven = g.checklist.filter((c) => c.checked).length;
    return {
      ...head,
      kind: 'validation',
      context: g.message,
      question: g.title,
      select: 'one',
      options: [
        { id: 'approve-subset', label: 'Validated: the ticked criteria are met', does: `${proven} of ${g.checklist.length} come ticked (proven by the tests); tick the ones you checked yourself. Those are recorded as validated by you; one left unticked goes on marked not verified, and pushing stays your call`, recommended: true, items: g.checklist.map((c) => ({ id: c.id, label: c.label, checked: c.checked })), answer: { kind: 'subset', criteria: true } },
        ...gateOptions(g.step, 1, g.title).filter((o) => o.action !== 'approve' && o.action !== 'approve-subset').map((o, n, all) => fromGateOption(o, n + 1, repos, all)),
      ],
    };
  }
  return {
    ...head,
    kind: VALIDATION_STEPS.has(g.step) ? 'validation' : 'decision',
    context: g.message,
    question: g.title,
    select: 'one',
    options: withSuggested(g, gateOptions(g.step, g.repos.length, g.title).map((o, n, all) => fromGateOption(o, n, repos, all))),
  };
}

/** The label of the proposed send-back: where the work goes back to. */
export const approveSuggestedLabel = (step: string): string => (step === 'planning' ? 'Approve re-plan' : 'Approve re-development');

/**
 * A question that carries J.O.B.S's proposed
 * send-back leads with it, recommended, so the person supervises the loop with one click instead of writing the instructions; Send back with instructions
 * (their own words) and the step's other answers stay.
 */
function withSuggested(g: Pick<PendingGate, 'step' | 'suggested'>, options: QuestionOption[]): QuestionOption[] {
  const words = g.suggested?.trim();
  if (!words) return options;
  const lead: QuestionOption = { id: 'revise-suggested', label: approveSuggestedLabel(g.step), does: `sends the work back to ${g.step === 'planning' ? 'Planning' : 'Development'} with J.O.B.S's proposed instructions: "${words.length > 240 ? `${words.slice(0, 240)}…` : words}"`, recommended: true, answer: { kind: 'gate', answer: { action: 'revise', instructions: words } } };
  return [lead, ...options.map(({ recommended: _r, ...o }) => o)];
}

/** The option of `q` by its id, or by its label (the chat passes the label the person picked; trailing dots and case do not matter). */
export function optionOf(q: Pick<Question, 'options'>, idOrLabel: string): QuestionOption | undefined {
  const want = idOrLabel.trim().replace(/[.…]+$/, '').toLowerCase();
  const byLabel = q.options.filter((o) => o.label.replace(/[.…]+$/, '').toLowerCase() === want);
  // an agent may name an option of its own "Stop": the person who says stop means the question's Stop, which does nothing further
  return q.options.find((o) => o.id.toLowerCase() === want) ?? byLabel.find((o) => o.id === ASK_STOP) ?? byLabel[0];
}

/**
 * The answer of a pick on the card: the option, and the items checked with it. `words`, `agent` and `proof` are not answers the registry takes:
 * the caller does them (the chat, the agent's choice, the proof flow). Undefined: the option does not exist, or a checklist was left empty.
 */
export function answerOfPick(q: Question, optionIds: readonly string[], items: readonly string[] = []): { answer: GateAnswer } | { then: Exclude<OptionAnswer['kind'], 'gate' | 'subset' | 'pick'>; option: QuestionOption } | { error: string } {
  if (!optionIds.length) return { error: 'Pick an option first.' };
  if (q.step === 'ask') {
    const own = optionIds.find((id) => id === ASK_STOP || id === ASK_OTHER);
    if (own === ASK_STOP) return { answer: { action: 'decline', byPerson: true } };
    if (own === ASK_OTHER) return { then: 'words', option: q.options.find((o) => o.id === ASK_OTHER)! };
    const known = optionIds.filter((id) => q.options.some((o) => o.id === id));
    if (known.length !== optionIds.length) return { error: 'That option is not one of this question any more. Look at the card again.' };
    if (q.select === 'one' && known.length !== 1) return { error: 'This question takes one option.' };
    return { answer: { action: 'choose', options: known } };
  }
  const o = q.options.find((x) => x.id === optionIds[0]);
  if (!o) return { error: 'That option is not one of this question any more. Look at the card again.' };
  switch (o.answer.kind) {
    case 'gate':
      return { answer: o.answer.answer };
    case 'pick':
      return { answer: { action: 'pick', verdict: o.answer.verdict } };
    case 'subset': {
      const known = (o.items ?? []).map((i) => i.id);
      const picked = items.filter((i) => known.includes(i));
      if (!picked.length) return { error: q.step === 'validation' ? 'Tick at least one criterion you validated (or send the change back, or stop).' : 'Check at least one.' };
      // Every repo of a pipeline step checked is a plain approval (the repo question is always a choice).
      // On Validation's checklist the ticks themselves are the answer (all ticked is the person validating every criterion, not a plain yes)
      if (o.answer.criteria) return { answer: { action: 'approve-subset', repos: [], criteria: picked } };
      return { answer: q.step !== 'repo' && q.step !== 'validation' && picked.length === known.length ? { action: 'approve' } : { action: 'approve-subset', repos: picked } };
    }
    default:
      return { then: o.answer.kind, option: o };
  }
}

/** The option ids (and checked items) an answer stands for, for the decision log. Empty: the answer is no option (a run closing its questions). */
export function chosenOf(q: Question, a: GateAnswer): { chosen: string[]; items?: string[]; words?: string } {
  switch (a.action) {
    case 'choose':
      return { chosen: [...a.options] };
    case 'approve-subset':
      return { chosen: ['approve-subset'], items: [...a.repos] };
    case 'revise':
      return { chosen: [q.step === 'dispute' ? 'other' : 'revise'], words: a.instructions };
    case 'pick':
      return a.verdict === 'other' ? { chosen: ['other'], ...(a.text ? { words: a.text } : {}) } : { chosen: [`pick:${a.verdict}`] };
    case 'recheck':
      return { chosen: ['recheck'] };
    case 'decline':
      return { chosen: ['decline'] };
    case 'approve':
      if (a.accountable) return { chosen: ['proceed'] };
      return { chosen: [q.step === 'repo' ? 'approve-subset' : 'approve'], ...(q.step === 'repo' && q.options[0]?.items?.[0] ? { items: [q.options[0].items[0].id] } : {}), ...(a.notes ? { words: a.notes } : {}) };
  }
}

/** What the agent is told about the person's answer to its own question. */
export function askAnswerText(g: PendingGate, a: GateAnswer, via: string): string {
  const opts = g.ask?.options ?? [];
  // The refinement's Approve: J.O.B.S does the post itself; the agent only says what happens
  if (g.ask?.purpose === 'refine-post') {
    const picked = a.action === 'choose' ? a.options[0] : a.action === 'revise' ? 'change' : 'skip';
    if (picked === 'post') return `The person chose to post it (${via}): J.O.B.S posts the refinement on ${g.key} now (the cockpit shows when it is on the ticket). Do not record it again; tell them in a line.`;
    if (picked === 'change') return `The person wants it changed before it is posted (${via})${a.action === 'revise' ? `: "${a.instructions}"` : ''}. Nothing was posted. ${a.action === 'revise' ? 'Change it as they said' : 'Ask them what to change with jobsAsk, change it'}, then record it again with jobsTechRefinement.`;
    return `The person chose not to post it (${via}). Nothing is posted; the refinement ends here. Say so in a line.`;
  }
  if (a.action === 'choose') {
    const picked = a.options.map((id) => opts.find((o) => o.id === id)).filter((o): o is NonNullable<typeof o> => !!o);
    return `The person answered "${g.ask?.question ?? g.title}" (${via}): ${picked.map((o) => `"${o.label}" (${o.id})`).join(', ')}. Act on it now; do not ask again.`;
  }
  if (a.action === 'revise') return `The person answered "${g.ask?.question ?? g.title}" in their own words (${via}): "${a.instructions}". Act on it now; ask again only if their words are ambiguous.`;
  return `The person chose Stop on "${g.ask?.question ?? g.title}" (${via}). Do not act on any of its options, and do not go on with the work that depended on it: say in a line what you would do instead, then stop and wait for them.`;
}

/** The options of a question as the chat offers them: one line each, with the id the answer takes. */
export function optionLines(q: Question): string[] {
  return q.options.map((o) => `- "${o.label}"${o.recommended ? ' (recommended)' : ''} [id ${o.id}]: ${o.does}${o.items?.length ? ` (${o.items.map((i) => i.label).join(', ')})` : ''}`);
}

/** The step's name for a sentence ("the plan", "the question"). */
export const stepName = (g: Pick<PendingGate, 'step'>): string => STEP_LABEL[g.step];


/**
 */
export function wordsPrompt(q: Question, o: Pick<QuestionOption, 'id' | 'label' | 'answer'>): string {
  const label = o.label.replace(/\s*\((say it|say how) in chat\)$/, '');
  const call =
    o.answer.kind === 'words' && o.answer.then === 'rewind'
      ? `jobsRewindPipeline ticketKey ${q.key}, to planning, instructions = my words below`
      : q.step === 'ask' || q.step === 'dispute'
        ? `jobsAnswerGate runId ${q.runId}, gateId ${q.gateId}, action revise, instructions = my words below`
        : `jobsAnswerGate runId ${q.runId}, gateId ${q.gateId}, choice "${label}", instructions = my words below`;
  return `On the J.O.B.S question "${q.question.replace(/^J\.O\.B\.S:\s*/, '')}" (${q.key}) I choose "${label}". Pass my words with ${call}, then go on. My words: `;
}
