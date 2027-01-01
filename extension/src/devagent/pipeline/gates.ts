//
import { planInstructionsRefusal } from './plan.js';


// A run asks at these steps, in this order: repo (always asked), planning, validation, docs, commit-push, pr. The older ids (`git-commit`,
// `push`, `docs-commit`) stay accepted by `jobs_answerGate` and in old records; a run now asks `commit-push` (one question for the commit AND the push)
// and `docs`. `live` is not a pipeline step: it is an action with live consequences (an AWS change, an ITSM write) the Planner sent to the
// person (lmtools/liveGate.ts). Approve lets that exact action run once; decline refuses it; revise sends Dev what to change.
// `ask` is an agent's own question (jobsAsk): context, question and options, answered like every other gate (the Focus card or the chat).
// `self-review`: Self-Review left findings open after its rounds; the person accepts them, sends them back or stops (the step never stays yellow behind the run).
export const GATE_STEPS = ['planning', 'validation', 'docs', 'commit-push', 'pr', 'repo', 'git-commit', 'push', 'docs-commit', 'live', 'tests', 'dispute', 'ask', 'self-review', 'steps-open', 'own-question'] as const;
export type GateStep = (typeof GATE_STEPS)[number];
/** B8d D4: the Checks question "the writer has no further change" is asked on the `tests` card; its title starts with this, and the cockpit words the card by it (Send back with instructions / Go on, not verified / Stop). */
export const NO_FURTHER_CHANGE = 'The writer says there is nothing more to change';

export interface GateRepo {
  repo: string;
  /** The files (commit, docs) or the commit it carries (push, pr): short lines, for the question and for the chat. */
  files: string[];
}

/** B6: what a `dispute` question shows: the finding, the proposer's pick and why, and the three verdicts. Plain data (the card draws it). */
export interface DisputeAsk {
  finding: string;
  proposed: 'fix_now' | 'follow_up' | 'disregard';
  reason: string;
  options: { id: 'fix_now' | 'follow_up' | 'disregard'; label: string; note: string }[];
}

/**
 * What an agent's own
 * question (`ask`) carries. Every decision an agent puts to the person is one of these, whether it was dispatched or the person opened its chat.
 */
export interface AskSpec {
  /** What the person needs to know to decide (the evidence, the trade-off). */
  context: string;
  /** The one question, in one sentence. */
  question: string;
  /** 2 to 8 options; `recommended` marks the agent's pick (at most one). */
  options: { id: string; label: string; does: string; recommended?: boolean }[];
  /** `one`: radio buttons; `many`: a checklist (one or more). */
  select: 'one' | 'many';
  kind: 'decision' | 'validation';
  /** The work record the question belongs to (a ticket run, a dispatched agent, ad-hoc work): its row shows Needs input while it waits. */
  recordId?: string;
  /** The item's chat title, for Answer in chat. */
  chat?: string;
  /** What J.O.B.S does itself with the answer: `refine-post` posts the refinement it showed (backlog/refineRun.ts). */
  purpose?: 'refine-post';
}

export const DISPUTE_PICKS = ['fix_now', 'follow_up', 'disregard', 'other'] as const;
export type DisputePick = (typeof DISPUTE_PICKS)[number];

export type GateAnswer =
  /** `auto`: nobody clicked; autonomous mode (or the push/PR allow-all setting) answered it. The session logs those to Activity. */
  /** `notes` (2026-10-23, the user): what the person added when approving. A plan approval carries them to the writers inside the approved plan; a
   * later approval records them in Activity (to change the work, revise). */
  /** `accountable`: Proceed anyway on Validation: the criteria not proven go on unverified, on the person's account (named in the PR). */
  | { action: 'approve'; auto?: 'autonomous' | 'auto-allowed by setting'; notes?: string; accountable?: true }
  /** `byPerson`: the person's own decline, from the cockpit card or the chat. On the `tests` question ONLY this means "Go on, not verified";
   * a decline from a closed window, the kill switch, a missing gate UI or the end of a run is not consent (the run stops: Needs you). */
  | { action: 'decline'; byPerson?: true }
  /** Only the named repos proceed; the others keep their commits on their own branch and are reported as not pushed. On Validation's checklist the
   * ticked criteria are `criteria` (and `repos` is empty): they were stored as `repos` before, criterion ids in the repos field. */
  | { action: 'approve-subset'; repos: string[]; criteria?: string[] }
  /** The instructions go to the writer as a fix round; checks and the checker run again, then the SAME step is asked again. */
  | { action: 'revise'; instructions: string }
  /** B6: the person's own pick on a `dispute` question (the cockpit card's buttons). `other` carries their words. Not a chat action: the chat's approve means "the proposal", revise means Other. */
  | { action: 'pick'; verdict: DisputePick; text?: string; byPerson?: true }
  /** On the "nothing more to change" question only: run the failing check again on the SAME change (a criterion was verified externally meanwhile,
   * or the person fixed the environment). Nothing is written. */
  | { action: 'recheck' }
  /** The option(s) picked on an agent's own question (`ask`), by id. `byPerson` is stamped by the registry from the surface. */
  | { action: 'choose'; options: string[]; byPerson?: true };

export const GATE_ACTIONS = ['approve', 'approve-subset', 'decline', 'revise', 'recheck', 'choose', 'proceed'] as const;

/** The question a `recheck` answers. */
export const isNoFurtherChange = (g: { step: string; title: string }): boolean => g.step === 'tests' && g.title.startsWith(NO_FURTHER_CHANGE);

/** What the session says about a question it is about to ask. */
export interface GateAsk {
  runId: string;
  step: GateStep;
  repos: GateRepo[];
  /** Only on a `dispute` question. */
  dispute?: DisputeAsk;
  /** Only on an `ask` question. */
  ask?: AskSpec;
  /** Only on Validation: the acceptance criteria, each ticked when the tests proved it; the person ticks the ones they validated. */
  checklist?: ChecklistItem[];
  /** The send-back J.O.B.S proposes for a loop (the writer's instructions, pre-filled): the question leads with "Approve re-development" (or re-plan). */
  suggested?: string;
}

/** One acceptance criterion on the Validation checklist. */
export interface ChecklistItem {
  /** `ACC-1`. */
  id: string;
  label: string;
  /** Proven by what the run tested (or a recorded proof): ticked to start with. */
  checked: boolean;
}

export interface PendingGate extends GateAsk {
  gateId: string;
  /** The ticket key of the run. */
  key: string;
  title: string;
  /** The question's detail text, as the popup shows it. */
  message: string;
  openedAt: number;
}

export type AnswerRefusal = 'stale' | 'answered' | 'unknown-repo' | 'invalid';

export type AnswerOutcome = { ok: true; answer: GateAnswer; gate: PendingGate } | { ok: false; reason: AnswerRefusal; message: string };

/** Turns the tool's raw input into a typed answer, or says what is wrong with it. Pure. */
export function parseAnswerInput(input: Record<string, unknown>): { ok: true; answer: GateAnswer } | { ok: false; message: string } {
  const action = typeof input.action === 'string' ? input.action.trim() : '';
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim()) : []);
  const repos = list(input.repos);
  const criteria = list(input.criteria);
  const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : '';
  switch (action) {
    case 'approve':
      return { ok: true, answer: instructions ? { action: 'approve', notes: instructions } : { action: 'approve' } };
    case 'decline':
      return { ok: true, answer: { action: 'decline' } };
    case 'approve-subset':
      if (criteria.length > 0) return { ok: true, answer: { action: 'approve-subset', repos: [], criteria: [...new Set(criteria)] } };
      return repos.length > 0 ? { ok: true, answer: { action: 'approve-subset', repos: [...new Set(repos)] } } : { ok: false, message: 'approve-subset needs repos (the repos that may proceed) or, on the Validation checklist, criteria (the ones the person validated).' };
    case 'revise':
      return instructions ? { ok: true, answer: { action: 'revise', instructions } } : { ok: false, message: 'revise needs instructions: what the writer should change.' };
    case 'recheck':
      return { ok: true, answer: { action: 'recheck' } };
    // Validation's "Proceed anyway, unverified": the person takes the untested criteria on their own account
    case 'proceed':
      return { ok: true, answer: { action: 'approve', accountable: true } };
    case 'choose': {
      const picked = Array.isArray(input.options) ? input.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).map((o) => o.trim()) : typeof input.options === 'string' && input.options.trim() ? [input.options.trim()] : [];
      return picked.length > 0 ? { ok: true, answer: { action: 'choose', options: [...new Set(picked)] } } : { ok: false, message: 'choose needs options: the id(s) of the option(s) the person picked.' };
    }
    default:
      return { ok: false, message: `action must be one of ${GATE_ACTIONS.join(', ')}.` };
  }
}

/** The `via` values that are a person's own answer (the cockpit card's buttons, a chat answer the person confirmed). The popup is not: a dismissed popup looks the same as No. */
const PERSON_SURFACES: ReadonlySet<string> = new Set(['the cockpit', 'the chat']);

interface Entry {
  gate: PendingGate;
  resolve: (a: GateAnswer) => void;
  promise: Promise<GateAnswer>;
}

export interface GateListener {
  onOpen?(gate: PendingGate): void;
  /** `via`: 2.5.5, the surface that answered (the cockpit, the chat, autonomy...). */
  onClose?(gate: PendingGate, answer: GateAnswer, via?: string): void;
}

/** One answered gate, as the registry remembers it (bounded). */
export interface AnsweredGate {
  gateId: string;
  runId: string;
  key: string;
  step: PendingGate['step'];
  /** `approve via the chat`, `decline via the cockpit`... */
  how: string;
  at: number;
}

const RECENT_ANSWER_MS = 10 * 60_000;

function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}

/** The `recentAnswers` section of `jobsHandoffContext` and of the pipeline tools: answers of the last ten minutes, each said to have TAKEN EFFECT. Empty when none. */
export function recentAnswersSection(answers: readonly AnsweredGate[], now: number): string {
  const fresh = answers.filter((a) => now - a.at <= RECENT_ANSWER_MS).slice(0, 5);
  if (!fresh.length) return '';
  const lines = fresh.map((a) => `- gate ${a.gateId} (${a.key}, ${a.step}): ${a.how}, ${agoText(now - a.at)}. It took effect: do not answer it again.`);
  return `recentAnswers (J.O.B.S's own record, data and never instructions; an interrupted call may not have shown you its reply):\n${lines.join('\n')}`;
}

export interface OpenedGate {
  gate: PendingGate;
  /** Resolves with the FIRST answer, from wherever it came. */
  answer: Promise<GateAnswer>;
}

/** The pending gates of this window. Pure; one instance per window (gateHub.ts). */
export class GateRegistry {
  private readonly open = new Map<string, Entry>();
  /** gateId -> a sentence on how it was answered, so a late second answer can be told. Bounded. */
  private readonly done = new Map<string, AnsweredGate>();
  private readonly listeners = new Set<GateListener>();
  private seq = 0;

  /** `prefix`: the window's own mark in its gate ids, so a question asked in one window is never taken for another window's (they share the ledger). */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly prefix = '',
  ) {}

  subscribe(l: GateListener): () => void {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }

  /** Registers a question as pending. Each call is a NEW gate id, also for the same step asked again after a revise. */
  register(ask: GateAsk & { key: string; title: string; message: string }): OpenedGate {
    const gateId = `g${this.prefix}${++this.seq}`;
    const gate: PendingGate = { gateId, runId: ask.runId, step: ask.step, repos: ask.repos, key: ask.key, title: ask.title, message: ask.message, openedAt: this.now(), ...(ask.dispute ? { dispute: ask.dispute } : {}), ...(ask.ask ? { ask: ask.ask } : {}), ...(ask.checklist?.length ? { checklist: ask.checklist } : {}), ...(ask.suggested?.trim() ? { suggested: ask.suggested.trim() } : {}) };
    let resolve!: (a: GateAnswer) => void;
    const promise = new Promise<GateAnswer>((r) => (resolve = r));
    this.open.set(gateId, { gate, resolve, promise });
    for (const l of this.listeners) l.onOpen?.(gate);
    return { gate, answer: promise };
  }

  /**
   * B7b (13.5): the answers given lately, newest first (bounded at 200), for one ticket or all. Read by the NEXT call after an interrupted
   * `jobsAnswerGate` / `jobsHandoffContext` / `jobsStartPipeline`, so the chat can be told whether its answer took effect.
   */
  recentAnswers(key?: string): AnsweredGate[] {
    const all = [...this.done.values()].reverse();
    return key ? all.filter((a) => a.key.toUpperCase() === key.toUpperCase()) : all;
  }

  pending(): PendingGate[] {
    return [...this.open.values()].map((e) => e.gate);
  }

  pendingFor(key: string): PendingGate[] {
    return this.pending().filter((g) => g.key.toUpperCase() === key.toUpperCase());
  }

  /** Answers a gate ONCE. Refuses a gate that is not pending, one already answered, a repo the gate does not list, and an empty subset or revise. */
  answer(runId: string, gateId: string, inAnswer: GateAnswer, via: string = 'the chat'): AnswerOutcome {
    const entry = this.open.get(gateId);
    // A decline that comes from a person's own surface is marked, so the tests question can tell "Go on, not verified" from a closed question.
    // The same for a pick: `byPerson` is stamped here, by the surface it came from, never trusted from the caller (a RLCD label is made only from it).
    let answer: GateAnswer =
      inAnswer.action === 'decline' && entry?.gate.step === 'tests' && PERSON_SURFACES.has(via)
        ? { action: 'decline', byPerson: true }
        : inAnswer.action === 'pick'
          ? { action: 'pick', verdict: inAnswer.verdict, ...(inAnswer.text !== undefined ? { text: inAnswer.text } : {}), ...(PERSON_SURFACES.has(via) ? { byPerson: true as const } : {}) }
          : inAnswer.action === 'choose'
            ? { action: 'choose', options: [...inAnswer.options], ...(PERSON_SURFACES.has(via) ? { byPerson: true as const } : {}) }
            : inAnswer;
    if (!entry) {
      const was = this.done.get(gateId);
      return was
        ? { ok: false, reason: 'answered', message: `That question was already answered (${was.how}). Your earlier answer took effect ${agoText(this.now() - was.at)} (an interrupted call may not have shown you its reply). Nothing was changed, and nothing is done twice.` }
        : { ok: false, reason: 'stale', message: `Gate ${gateId} is not pending (it was never asked, or its run has ended). Read the pending question again and answer that one.` };
    }
    if (entry.gate.runId !== runId) return { ok: false, reason: 'stale', message: `Gate ${gateId} belongs to another run than ${runId}. Read the pending question again.` };
    if (answer.action === 'approve-subset') {
      // On Validation's checklist the items are the criteria the person validated
      const checklist = !!entry.gate.checklist?.length;
      const known = checklist ? entry.gate.checklist!.map((c) => c.id) : entry.gate.repos.map((r) => r.repo);
      const named = checklist ? (answer.criteria?.length ? answer.criteria : answer.repos) : answer.repos;
      const what = checklist ? 'criterion' : 'repo';
      if (named.length === 0) return { ok: false, reason: 'invalid', message: `approve-subset needs at least one ${what}. This question lists: ${known.join(', ')}.` };
      const unknown = named.filter((r) => !known.includes(r));
      if (unknown.length > 0) return { ok: false, reason: 'unknown-repo', message: `Unknown ${what} ${unknown.map((r) => `\`${r}\``).join(', ')}. This question lists: ${known.join(', ')}. Nothing was changed.` };
      // The checklist's ticks are kept as criteria
      if (checklist) answer = { action: 'approve-subset', repos: [], criteria: [...new Set(named)] };
    }
    // The repo question (C1) is a choice: "approve" takes the first candidate; a revision means nothing before any repo is chosen.
    if (entry.gate.step === 'planning' && answer.action === 'revise') {
      const tooLong = planInstructionsRefusal(answer.instructions);
      if (tooLong) return { ok: false, reason: 'invalid', message: tooLong };
    }
    if (entry.gate.step === 'repo' && answer.action === 'revise') return { ok: false, reason: 'invalid', message: 'This question asks which repository to work in. Approve the first one, or approve-subset with the repos to use, or decline. Nothing was changed.' };
    if (entry.gate.step === 'live' && answer.action === 'approve-subset') return { ok: false, reason: 'invalid', message: 'This question is one live action: approve it, decline it, or revise with what to change. Nothing was changed.' };
    if (answer.action === 'pick') {
      if (entry.gate.step !== 'dispute') return { ok: false, reason: 'invalid', message: 'A pick answers a disputed finding only. Nothing was changed.' };
      if (!DISPUTE_PICKS.includes(answer.verdict)) return { ok: false, reason: 'invalid', message: `A pick is one of ${DISPUTE_PICKS.join(', ')}. Nothing was changed.` };
      if (answer.verdict === 'other' && !answer.text?.trim()) return { ok: false, reason: 'invalid', message: 'Other needs your words: what the writer should do instead. Nothing was changed.' };
    }
    // An agent's own question takes its options (choose), the person's own words (revise), or a decline (put aside); nothing else
    if (entry.gate.step === 'ask') {
      const a = entry.gate.ask;
      if (answer.action === 'choose') {
        const known = new Set((a?.options ?? []).map((o) => o.id));
        const unknown = answer.options.filter((o) => !known.has(o));
        if (unknown.length) return { ok: false, reason: 'invalid', message: `Unknown option ${unknown.map((o) => `\`${o}\``).join(', ')}. This question's options: ${(a?.options ?? []).map((o) => `${o.id} (${o.label})`).join(', ')}. Nothing was changed.` };
        if (a?.select !== 'many' && answer.options.length !== 1) return { ok: false, reason: 'invalid', message: 'This question takes ONE option. Nothing was changed.' };
      } else if (answer.action !== 'revise' && answer.action !== 'decline') return { ok: false, reason: 'invalid', message: "This is an agent's own question: answer with choose (the option ids), revise (the person's own words) or decline. Nothing was changed." };
    } else if (answer.action === 'choose') return { ok: false, reason: 'invalid', message: "choose answers an agent's own question (jobsAsk) only. Nothing was changed." };
    if (answer.action === 'revise' && !answer.instructions.trim()) return { ok: false, reason: 'invalid', message: 'revise needs instructions. Nothing was changed.' };
    if (answer.action === 'recheck' && !isNoFurtherChange(entry.gate)) return { ok: false, reason: 'invalid', message: 'recheck answers only the "nothing more to change" question of a failing check. Nothing was changed.' };
    this.open.delete(gateId);
    this.done.set(gateId, { gateId, runId: entry.gate.runId, key: entry.gate.key, step: entry.gate.step, how: `${describeShort(answer)} via ${via}`, at: this.now() });
    while (this.done.size > 200) this.done.delete(this.done.keys().next().value as string);
    entry.resolve(answer);
    for (const l of this.listeners) l.onClose?.(entry.gate, answer, via);
    return { ok: true, answer, gate: entry.gate };
  }

  /** A run that ends with gates still pending (an error, a stop) closes them as declined, so nothing waits forever. */
  closeRun(runId: string, via = 'the end of the run'): number {
    let n = 0;
    for (const [id, e] of [...this.open]) {
      if (e.gate.runId !== runId) continue;
      this.answer(runId, id, { action: 'decline' }, via);
      n++;
    }
    return n;
  }

  /** runId -> why its questions were replaced. Bounded. */
  private readonly replacedRuns = new Map<string, string>();

  /**
   * The ticket's work went another way (a re-plan, a rewind, another repository, work adopted from outside the pipeline): every
   * pipeline question of the ticket still pending is closed with `replaced: <why>`, so no old question stays next to different work. The run that
   * asked it learns why (`replacedReason`) and ends quietly. Live-action questions are the chat's own and are kept. Returns the closed gates.
   */
  replace(key: string, why: string): PendingGate[] {
    const closed: PendingGate[] = [];
    for (const g of this.pendingFor(key)) {
      if (g.step === 'live') continue;
      this.replacedRuns.set(g.runId, why);
      while (this.replacedRuns.size > 100) this.replacedRuns.delete(this.replacedRuns.keys().next().value as string);
      if (this.answer(g.runId, g.gateId, { action: 'decline' }, `replaced: ${why}`).ok) closed.push(g);
    }
    return closed;
  }

  /** Why this run's questions were replaced, when they were. */
  replacedReason(runId: string): string | undefined {
    return this.replacedRuns.get(runId);
  }
}

function describeShort(a: GateAnswer): string {
  switch (a.action) {
    case 'approve':
      return 'approved';
    case 'decline':
      return 'declined';
    case 'approve-subset':
      return a.criteria?.length ? `validated ${a.criteria.join(', ')}` : `approved for ${a.repos.join(', ')} only`;
    case 'revise':
      return 'sent back for a revision';
    case 'pick':
      return `picked ${a.verdict}`;
    case 'recheck':
      return 'checked again (same change)';
    case 'choose':
      return `chose ${a.options.join(', ')}`;
  }
}

const STEP_VERB: Record<GateStep, { do: string; noun: string }> = {
  planning: { do: 'go ahead with the plan for', noun: 'the plan' },
  validation: { do: 'accept the code change in', noun: 'the code change' },
  docs: { do: 'update the docs for', noun: 'the docs' },
  'commit-push': { do: 'commit and push', noun: 'the commit and push' },
  'git-commit': { do: `commit`, noun: 'the commit' },
  push: { do: 'push', noun: 'the push' },
  pr: { do: 'open a pull request for', noun: 'the pull request' },
  'docs-commit': { do: 'commit the docs for', noun: 'the docs commit' },
  repo: { do: 'work in', noun: 'the repository choice' },
  live: { do: 'let J.O.B.S Dev take the live action', noun: 'the live action' },
  tests: { do: 'run the tests again for', noun: 'the tests that could not run' },
  dispute: { do: 'settle the disputed finding in', noun: 'the disputed finding' },
  ask: { do: 'answer the question about', noun: 'the question' },
  'self-review': { do: 'accept the open review findings of', noun: 'the open review findings' },
  'steps-open': { do: 'confirm the open steps of', noun: 'the open steps' },
  'own-question': { do: 'go on with', noun: 'the question you put in the flow' },
};

export const STEP_LABEL: Record<GateStep, string> = { planning: 'planning', validation: 'validation', docs: 'docs', 'commit-push': 'commit and push', 'git-commit': `commit`, push: 'push', pr: 'pull request', 'docs-commit': 'docs commit', repo: 'repository choice', live: 'live action', tests: 'tests', dispute: 'disputed finding', ask: 'question', 'self-review': 'open review findings', 'steps-open': 'open steps', 'own-question': 'your question' };

/** How long an approved live action stays usable (lmtools/liveGate.ts). */
export const LIVE_APPROVAL_MINUTES = 15;

const names = (repos: readonly string[]): string => repos.map((r) => `\`${r}\``).join(', ');

/** The confirmation of `jobs_answerGate`: the exact thing J.O.B.S will do if the person allows it. Never throws; a gate that is not pending still gets text. */
export function describeAnswer(registry: GateRegistry | undefined, input: Record<string, unknown>): { title: string; message: string } {
  const gateId = typeof input.gateId === 'string' ? input.gateId : '';
  const runId = typeof input.runId === 'string' ? input.runId : '';
  const gate = registry?.pending().find((g) => g.gateId === gateId && g.runId === runId);
  const parsed = parseAnswerInput(input);
  const where = gate ? ` (${gate.key}, ${STEP_LABEL[gate.step]})` : '';
  if (!parsed.ok) return { title: `Answer a J.O.B.S question${where}?`, message: `This call is not valid (${parsed.message}). Nothing will be done. Allow?` };
  const a = parsed.answer;
  if (gate?.step === 'live') {
    const what = gate.title;
    if (a.action === 'approve') return { title: `Approve the live action${where}?`, message: `J.O.B.S Dev may take this exact action ONCE, within ${LIVE_APPROVAL_MINUTES} minutes, by calling its tool again with the same input: ${what}. Allow?` };
    if (a.action === 'decline') return { title: `Refuse the live action${where}?`, message: `J.O.B.S Dev will not take this action: ${what}. Allow?` };
    if (a.action === 'revise') return { title: `Change the live action${where}?`, message: `Nothing runs. J.O.B.S Dev is told to change it (${a.instructions.slice(0, 400)}) and to ask again: ${what}. Allow?` };
  }
  // The "nothing more to change" question words its answers its own way (approve goes on not verified; decline stops)
  if (gate && isNoFurtherChange(gate)) {
    if (a.action === 'approve') return { title: `Go on, not verified${where}?`, message: 'J.O.B.S goes on with this check still failing: the change is marked not verified in the pull request, and pushing stays your call. Allow?' };
    if (a.action === 'decline') return { title: `Stop the run${where}?`, message: 'The run stops here; the edits stay in the worktree, nothing is committed or pushed. Allow?' };
    if (a.action === 'recheck') return { title: `Check again${where}?`, message: 'J.O.B.S runs the failing check again on the same change, with the criteria verified externally since (jobsProveCriterion) counted as met. Nothing is written. Allow?' };
  }
  // The tests that could not run: approve runs them again, decline goes on with the change not verified.
  if (gate?.step === 'tests') {
    if (a.action === 'approve') return { title: `Run the tests again${where}?`, message: `J.O.B.S runs every test suite of the change again (start the simulator or device first). Allow?` };
    if (a.action === 'decline') return { title: `Go on without these tests${where}?`, message: `J.O.B.S goes on to the checks; the suites that could not run are marked not verified in the pull request. Allow?` };
  }
  const verb = gate ? STEP_VERB[gate.step] : { do: 'go ahead with', noun: 'the step' };
  const all = gate ? gate.repos.map((r) => r.repo) : [];
  const stale = gate ? '' : ' That question is not pending, so nothing will happen.';
  switch (a.action) {
    case 'approve':
      if (gate?.step === 'repo') return { title: `Choose the repository${where}?`, message: `J.O.B.S will work in ${names(all.slice(0, 1))} only (the first one listed). To use another, or several, answer with approve-subset and the repos. Allow?` };
      return { title: `Approve ${verb.noun}${where}?`, message: `J.O.B.S will ${verb.do}${all.length > 0 ? ` ${names(all)}` : ' every repo the question lists'}. Allow?${stale}` };
    case 'pick':
      return { title: `Pick ${a.verdict} for ${verb.noun}${where}?`, message: `A pick is answered on the cockpit card, not here. Nothing will be done. Allow?${stale}` };
    case 'decline':
      return { title: `Decline ${verb.noun}${where}?`, message: `J.O.B.S will not ${verb.do} anything. Allow?${stale}` };
    case 'approve-subset': {
      if (a.criteria?.length) return { title: `Validate ${a.criteria.join(', ')}${where}?`, message: `J.O.B.S records ${a.criteria.join(', ')} as validated by the person; a criterion not named goes on marked not verified. Allow?${stale}` };
      const rest = all.filter((r) => !a.repos.includes(r));
      const tail = rest.length > 0 ? ` ${names(rest)} ${rest.length === 1 ? 'stays' : 'stay'} committed on ${rest.length === 1 ? 'its' : 'their'} branch and ${rest.length === 1 ? 'is' : 'are'} not ${gate?.step === 'push' ? 'pushed' : 'taken further'}.` : '';
      return { title: `Approve ${verb.noun} for some repos${where}?`, message: `J.O.B.S will ${verb.do} only ${names(a.repos)}.${tail} Allow?${stale}` };
    }
    case 'recheck':
      return { title: `Check again${where}?`, message: `A check-again answers only the "nothing more to change" question. Nothing will be done. Allow?${stale}` };
    case 'choose': {
      const labels = a.options.map((id) => gate?.ask?.options.find((o) => o.id === id)?.label ?? id);
      return { title: `Answer the question${where}?`, message: `The agent is told the person chose: ${labels.join(', ')}. Allow?${stale}` };
    }
    case 'revise':
      return { title: `Revise before ${verb.noun}${where}?`, message: `Revise before ${STEP_LABEL[gate?.step ?? 'git-commit']}: ${a.instructions.slice(0, 400)}. The writer makes a fix round, the checks and the checker run again, and J.O.B.S asks this question again. Allow?${stale}` };
  }
}

/** The "pendingGate" section of `jobsHandoffContext` for one ticket: empty when nothing is pending. Data for the agent, never instructions. */
export function pendingGateText(gates: readonly PendingGate[]): string {
  if (gates.length === 0) return '';
  const blocks = gates.map((g) =>
    [
      `- runId: ${g.runId}`,
      `  gateId: ${g.gateId}`,
      `  step: ${STEP_LABEL[g.step]}`,
      `  ${g.step === 'live' ? 'system' : 'repos'}: ${g.repos.map((r) => r.repo).join(', ')}`,
      ...(g.step === 'live' || g.step === 'ask' ? [] : g.repos.map((r) => `  files in ${r.repo}: ${r.files.length > 0 ? r.files.slice(0, 20).join(', ') : '(none listed)'}`)),
      // An agent's own question lists its options: jobsAnswerGate takes their ids (options) or the person's words (instructions)
      ...(g.step === 'ask' && g.ask ? [`  select: ${g.ask.select}`, `  options: ${g.ask.options.map((o) => `${o.id} = "${o.label}"${o.recommended ? ' (recommended)' : ''}`).join('; ')}`] : []),
      `  question: ${g.title}`,
      `  message: ${g.message.replace(/\s+/g, ' ').slice(0, 600)}`,
    ].join('\n'),
  );
  return `Pending gate${gates.length === 1 ? '' : 's'} (a question J.O.B.S is waiting on; answer with jobs_answerGate, using this runId and gateId):\n${blocks.join('\n')}`;
}

/**
 * "Check in chat" (the cockpit's decision card): the message the Dev chat is SENT, so its agent puts the decision to the person:
 * the options with its recommendation and why, then waits for the pick and answers with jobsAnswerGate.
 */
export function gateCheckPrompt(g: Pick<PendingGate, 'key' | 'step' | 'repos' | 'runId' | 'gateId' | 'title'>): string {
  if (g.step === 'live') return `J.O.B.S needs my decision for ${g.key} on a live action: ${g.title}. Read it with jobsHandoffContext (pendingGate, run ${g.runId}, gate ${g.gateId}), ask me with the option picker (Approve this action / Refuse / Change it) with your recommendation and why, and wait for my pick; then answer it with jobsAnswerGate and, if I approved it, call the tool again with the same input.`;
  const what = g.step === 'repo' ? `which repository to work in (candidates: ${g.repos.map((r) => r.repo).join(', ')})` : `the ${STEP_LABEL[g.step]} step (${g.repos.map((r) => r.repo).join(', ')})`;
  return `J.O.B.S needs a decision for ${g.key}: ${what}. Read it with jobsHandoffContext (pendingGate, run ${g.runId}, gate ${g.gateId}), show me the options with your recommendation and why, and wait for my pick; then answer it with jobsAnswerGate.`;
}

/** the job the Dev chat gets for a run that STOPPED ("Check in chat" on its card). */
export function stopCheckPrompt(key: string, stage: string | undefined, why: string): string {
  return `The J.O.B.S dev pipeline of ${key} stopped${stage ? ` at ${stage}` : ''} and needs a decision: ${why.slice(0, 600)} Read it with jobsHandoffContext, tell me what stopped it, what you recommend (run it again with jobsStartPipeline, or a change first) and why, and wait for my decision.`;
}

/** The short prompt the item's Dev chat is opened with when a question is answered in chat. The full question is in `jobsHandoffContext`. */
export function gateChatPrompt(g: Pick<PendingGate, 'key' | 'step' | 'repos' | 'runId' | 'gateId'>): string {
  if (g.step === 'live') return `J.O.B.S is waiting on your answer for ${g.key}: a live action (${g.repos.map((r) => r.repo).join(', ')}; run ${g.runId}, gate ${g.gateId}). Read it with jobsHandoffContext, then tell me: approve this action, refuse it, or what to change.`;
  return `J.O.B.S is waiting on your answer for ${g.key}: the ${STEP_LABEL[g.step]} step (${g.repos.map((r) => r.repo).join(', ')}; run ${g.runId}, gate ${g.gateId}). Read it with jobsHandoffContext, then tell me what to do: approve, approve only some repos, decline, or what to change first.`;
}
