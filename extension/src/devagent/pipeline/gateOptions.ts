// The answers of a pipeline question, ONE table
// for the cockpit's card and the chat. The card draws these buttons; the chat offers the same choices, each with the exact jobsAnswerGate call it is,
// so the person sees the same options in both places and the chat never invents others. Pure.

import { NO_FURTHER_CHANGE } from './gates.js';

/** The card's primary answer per step (an approval). */
export const GATE_PRIMARY: Readonly<Record<string, string>> = {
  planning: 'Approve plan',
  validation: 'Validated: every criterion checked',
  'commit-push': 'Commit & push',
  'git-commit': 'Commit',
  push: 'Push',
  pr: 'Open PR',
  docs: 'Commit docs',
  repo: 'Use these repos',
  live: 'Approve this action',
  tests: 'Run the tests again',
  'self-review': 'Accept them as they are',
  'steps-open': 'Confirm them done',
  'own-question': 'Go on',
};

/** The send-back answer per step: what it asks the work to do again (a revise, with the person's words). */
export const REVISE_LABEL: Readonly<Record<string, string>> = { planning: 'Rewrite the plan', validation: 'Send back to Development', 'commit-push': 'Send back to Development', 'git-commit': 'Send back to Development', push: 'Send back to Development', pr: 'Send back to Development', docs: 'Rewrite the docs', tests: 'Fix the tests', 'self-review': 'Send back with instructions', 'steps-open': 'Send back with instructions', 'own-question': 'Send back with instructions' };

/** The decline answer, where "Decline" says too little. */
export const REFUSE_LABEL: Readonly<Record<string, { label: string; title: string }>> = { 'self-review': { label: 'Stop', title: 'ends the run; the edits stay in the worktree, uncommitted' }, 'steps-open': { label: 'Stop', title: 'ends the run; the edits stay in the worktree, uncommitted' }, 'own-question': { label: 'Stop', title: 'ends the run; its work stays on this PC' }, tests: { label: 'Go on, not verified', title: 'Goes on without these tests: the change is marked not verified in the pull request' } };

export interface GateOption {
  label: string;
  /** The jobsAnswerGate action, or `rewind` for Back to Planning (jobsRewindPipeline to planning, with the person's words). */
  /** `manual` (Test manually: a terminal on the worktree, the question stays open) and `proceed` (Proceed anyway, unverified, on the person's account). */
  action: 'approve' | 'decline' | 'revise' | 'approve-subset' | 'rewind' | 'recheck' | 'manual' | 'proceed';
  /** What the option does, in one line. */
  does: string;
  /** The person's words are part of the answer (instructions). */
  words?: boolean;
  /** The option J.O.B.S recommends (else the first). */
  recommended?: boolean;
}

/** One label for the person's own words. */
export const SEND_BACK = 'Send back with instructions';

/** Validation's two answers for what the tests could not prove. */
export const TEST_MANUALLY = 'Test manually';
export const PROCEED_UNVERIFIED = 'Proceed anyway, unverified (on you)';

/** What a send-back does at each step. */
const SEND_BACK_DOES: Readonly<Record<string, string>> = {
  planning: 'the planner writes a new plan with your words, then this question comes back',
  docs: 'the docs are written again with your words, then this question comes back',
  tests: 'the writer fixes the tests with your words, then they run again',
  'own-question': 'Development takes your words, and the run goes on from there',
};

/**
 * That question's own options, as its card draws them.
 */
export function noChangeOptions(title = ''): GateOption[] {
  // A proof clears unproven CRITERIA only, so it is offered only when the failing check is the criteria's (validation), never a command's
  const commandFailed = / failing (tests|lint|typecheck|unit|integration|e2e|build) check /.test(title);
  const out: GateOption[] = [
    ...(commandFailed ? [] : [{ label: 'Verified externally', action: 'recheck' as const, does: "FIRST jobsProveCriterion for each failing criterion with its evidence (a run record entry or a CI run that J.O.B.S checks; the person's own proof is confirmed by them in J.O.B.S), THEN this: the check runs again on the same change and counts them met" }]),
    { label: 'Check again', action: 'recheck', recommended: true, does: 'runs the failing check again on the same change (nothing is written)' },
    { label: 'Go on, not verified', action: 'approve', does: "goes on with the check failing; the change is marked not verified and pushing stays the person's call" },
    { label: 'Stop', action: 'decline', does: 'ends the run; the edits stay in the worktree' },
    { label: SEND_BACK, action: 'revise', words: true, does: 'Development does what the person says, Self-Review reads it, then the check runs again' },
  ];
  return out;
}

/**
 * The option the person picked, by its label, is the answer. Code maps it, never the model. Undefined: no option has that label.
 */
export function optionByLabel(g: { step: string; repos: readonly unknown[]; title: string }, label: string): GateOption | undefined {
  const want = label.trim().replace(/[.…]+$/, '').toLowerCase();
  return gateOptions(g.step, g.repos.length, g.title).find((o) => o.label.replace(/[.…]+$/, '').toLowerCase() === want);
}

/** The options of a question at `step`, in the card's order. `repos`: several repos are asked at once (approve some of them). `title`: the question's (the "nothing more to change" one has its own). */
export function gateOptions(step: string, repos = 1, title = ''): GateOption[] {
  if (step === 'tests' && title.startsWith(NO_FURTHER_CHANGE)) return noChangeOptions(title);
  const out: GateOption[] = [{ label: GATE_PRIMARY[step] ?? 'Approve', action: 'approve', does: step === 'tests' ? 'runs the suites again (start what was missing first)' : step === 'self-review' ? 'Self-Review counts as done by you, with these findings noted; the run goes on' : step === 'steps-open' ? 'the open steps count as done by you, as they are; the run goes on' : 'approves it; the run goes on' }];
  // The step's own answers first, then Stop, then the person's own words
  if (step === 'validation') {
    out.push({ label: TEST_MANUALLY, action: 'manual', does: 'a terminal opens on the run\'s worktree with what to check; the question stays open for your result' });
    out.push({ label: PROCEED_UNVERIFIED, action: 'proceed', does: 'the criteria not proven go on unverified, on your account: the pull request names them and you as accountable' });
    out.push({ label: 'Back to Planning', action: 'rewind', words: true, does: 'the planner writes a new plan with your words and its previous plan' });
  }
  if (repos > 1) out.push({ label: 'Only some repos', action: 'approve-subset', does: 'only the repos the person names go on' });
  const refuse = REFUSE_LABEL[step];
  out.push({ label: refuse?.label ?? 'Stop', action: 'decline', does: refuse?.title ?? 'the run stops here; nothing more is done for it, and the edits stay in the worktree' });
  if (REVISE_LABEL[step]) out.push({ label: SEND_BACK, action: 'revise', words: true, does: SEND_BACK_DOES[step] ?? 'Development does it again with your words, then this question comes back' });
  return out;
}
