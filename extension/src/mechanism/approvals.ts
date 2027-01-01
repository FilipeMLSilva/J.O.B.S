// Stage H1: the Mechanism view's "Approvals" section: for every human-in-the-loop step, whether J.O.B.S asks, answers it
// itself (autonomous mode), or is blocked by a guard that no mode answers. The decision is `autonomy/approvals.ts`; this
// only describes it. Pure and `vscode`-free.

import { APPROVAL_ACTIONS, AUTONOMOUS_SETTING, type ApprovalAction } from '../autonomy/approvals.js';
import { skipsAction, type SkipSettings } from '../autonomy/perGate.js';
import type { StateTone } from './model.js';

export interface AutonomyInfo {
  /** `jobs.autonomous`, confirmed. */
  autonomous: boolean;
  /** `jobs.dev.allowPushAndPrWithoutAsking`, confirmed. */
  allowPushAndPr?: boolean;
  /** The switches. When given, each pipeline question follows its own; the rest follow "all of them on" (autonomous mode). */
  skips?: SkipSettings;
  /** `jobs.autonomous.skip.decisions`: the agent decides the choices (which repository; start with open questions). */
  decisions?: boolean;
}

export type ApprovalMode = 'asks' | 'autonomous' | 'auto-allowed' | 'guard-blocked' | 'never' | 'click-only';

export interface ApprovalRowView {
  id: string;
  label: string;
  mode: ApprovalMode;
  modeLabel: string;
  tone: StateTone;
  /** The guard(s) that stay in force whatever the mode is. */
  guard: string;
}

const ACTIONS: Record<ApprovalAction, { label: string; guard: string }> = {
  edit: { label: 'Apply the developer agent\'s edits', guard: 'Probable secrets in the diff: this question is always asked' },
  'plan-approve': { label: 'Approve the plan (Planning)', guard: 'Nothing is written before the plan is approved or trusted; the planner model never edits code' },
  validate: { label: 'Validate the code change (Validation)', guard: 'Probable secrets in the diff: always asked. Nothing is committed before Commit & Push' },
  'git-commit': { label: 'Commit and push (one question)', guard: 'The secret scan blocks the commit; repository hooks run (never --no-verify); a hook that rejects goes back to Development' },
  'clear-checkout': { label: 'Clear promoted changes from my own folder', guard: 'Discards uncommitted work: no mode answers it, only a yes from you; only the files that were moved are touched' },
  'docs-commit': { label: 'Update docs for the touched files (cost quoted first)', guard: 'The cost is quoted before any model request; the secret scan covers the docs commit; hooks run' },
  push: { label: 'Push the ticket branch', guard: 'Protected branches, hooks, never force-push' },
  pr: { label: 'Open a pull request', guard: 'Opening never merges' },
  'review-post': { label: 'Post a review or a Re-check', guard: 'Posted only through the approval; the secret scan covers the text' },
  'jira-assign': { label: 'Assign a Jira ticket to me', guard: 'Dev/PO mode lock; sensitive tickets never reach a model' },
  'jira-transition': { label: 'Move a Jira ticket', guard: 'Transition names are detected, never guessed' },
  'jira-write': { label: 'Other Jira write (worklog, comment)', guard: 'Dev/PO mode lock' },
  'ticket-match': { label: 'Use the ticket matched to ad-hoc work', guard: 'No match: it still stops and asks' },
  'po-handoff': { label: 'Create a ticket (single PO-mode write)', guard: 'A single write; the mode lock is intact, so it waits while any decision is pending' },
  'choose-repo': { label: 'Choose the repository when the ticket does not say', guard: 'A choice, not an approval: only jobs.autonomous.skip.decisions lets the agent make it (from the evidence, up to 3 tries; asked when it cannot); a question you can answer in chat' },
  'tests-env': { label: 'Tests that could not run (no simulator, device or tool)', guard: 'Always asked, whatever the mode: run them again, go on with the change marked not verified, or answer in chat' },
  'steps-open': { label: 'A step behind the run is still open (failed or sent back)', guard: 'Always asked, whatever the mode: confirm it done as it is, send the change back with your words, or stop. The run never moves on past a step that is not green' },
  'own-question': { label: 'A question you put in your flow "Develop a ticket"', guard: 'Always asked, whatever the mode: go on, send the change back with your words, or stop' },
  'review-open': { label: 'Self-Review findings left open after its rounds', guard: 'Always asked, whatever the mode: accept them as they are (Self-Review counts as done by you), send them back with your words, or stop' },
  dispute: { label: 'A review finding RLCD and the Planner could not settle', guard: 'Always asked, whatever the mode: Fix now, Follow-up story, Disregard or your own words; your choice teaches RLCD. A follow-up story asks again before anything is written to Jira' },
  'start-with-ambiguities': { label: 'Start development with open ambiguities', guard: 'Shown only when the backlog refinement left questions open; with jobs.autonomous.skip.decisions the agent decides (asked when it cannot); the choice is recorded either way' },
};

export function deriveApprovalRows(info: AutonomyInfo): ApprovalRowView[] {
  const rows = APPROVAL_ACTIONS.map<ApprovalRowView>((id) => {
    const a = ACTIONS[id];
    // the choices follow their own switch, never the five: the agent decides them, and asks when it cannot.
    if ((id === 'choose-repo' || id === 'start-with-ambiguities') && info.decisions) return { id, label: a.label, mode: 'autonomous', modeLabel: 'the agent decides (asks when it cannot)', tone: 'degraded', guard: a.guard };
    if (id === 'choose-repo' || id === 'tests-env' || id === 'dispute' || id === 'review-open' || id === 'steps-open' || id === 'own-question') return { id, label: a.label, mode: 'asks', modeLabel: 'asks', tone: 'none', guard: a.guard };
    if (info.skips ? skipsAction(info.skips, id) : info.autonomous) return { id, label: a.label, mode: 'autonomous', modeLabel: 'autonomous', tone: 'degraded', guard: a.guard };
    if ((id === 'push' || id === 'pr' || id === 'docs-commit') && info.allowPushAndPr) return { id, label: a.label, mode: 'auto-allowed', modeLabel: 'auto-allowed by setting', tone: 'working', guard: a.guard };
    return { id, label: a.label, mode: 'asks', modeLabel: 'asks', tone: 'none', guard: a.guard };
  });
  rows.push({ id: 'guards', label: 'Secret scan, sensitive tickets, budget, context cap, kill switch', mode: 'guard-blocked', modeLabel: 'guard-blocked', tone: 'none', guard: `Guards are not approvals: ${AUTONOMOUS_SETTING} never answers them` });
  rows.push({ id: 'merge', label: 'Merge a pull request', mode: 'click-only', modeLabel: 'only on your click', tone: 'none', guard: 'Only your click on Merge in the cockpit, after a fresh re-check. Never autonomous, never auto-allowed, never a tool call' });
  return rows;
}
