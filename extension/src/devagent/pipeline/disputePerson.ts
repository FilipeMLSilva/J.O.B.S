// A dispute that reached the person (RLCD and the Planner could not settle it). The person is asked on the EXISTING needs-you card (a `dispute` gate:
// Fix now / Follow-up story / Disregard with the proposer's pick preselected, plus Other with a box). What happens next:
//   - the person's pick is recorded as an RLCD label, and ONLY the person's own answer ever is: never the proposer's pick, a stale or
//     unmarked answer, an error or a closed question;
//   - Fix now goes back to the writer once more; Other sends the person's words to the writer;
//   - Disregard writes an Activity line with its reason;
//   - Follow-up story drafts a story, asks consent, and writes it through the one Jira writer only after the yes.
// Every port is injected, so this is `vscode`-free and testable with scripted answers.

import { VERDICT_LABEL, disputeFeatures, proposeVerdict, DISPUTE_VERDICTS, type DisputeVerdictId } from './disputeProposer.js';
import type { DisputeAsk, GateAnswer } from './gates.js';
import type { DisputeCase } from './disputes.js';

export interface StoryDraft {
  /** The ticket whose review raised it (its key names the Jira project the story goes to). */
  ticket: string;
  summary: string;
  description: string;
  /** The exact text the person is asked about; the write carries it as its consent. */
  consentText: string;
}

export type PersonOutcome =
  | { kind: 'fix_now' }
  | { kind: 'disregard'; reason: string }
  | { kind: 'follow_up'; created?: string; note: string }
  | { kind: 'other'; text: string }
  /** No usable answer from the person: the run stops (Needs you), as it did before this batch. */
  | { kind: 'stop'; why: string };

export interface RlcdLabel {
  id: string;
  case: DisputeCase;
  /** `option:N` (1-based, in the order fix_now, follow_up, disregard) or `other`. */
  choice: string;
  why?: string;
}

export interface DisputePersonDeps {
  /** Shows the card and waits for the person's answer. Throws or resolves to a non-pick when it was not answered by the person. */
  ask(dispute: DisputeAsk, c: DisputeCase): Promise<GateAnswer>;
  /** Records the person's tie-break as an RLCD training row. Called ONLY with the person's own answer. */
  label(l: RlcdLabel): Promise<void>;
  /** The consent question for the drafted story: true only on the person's explicit yes. */
  confirmStory(draft: StoryDraft): Promise<boolean>;
  /** The one Jira writer (JiraPoWriter / the write funnel). Absent: the story is drafted and said, never written. */
  createStory?(draft: StoryDraft, consent: { via: 'panel-click'; text: string }): Promise<{ ok: true; key?: string; summary: string } | { ok: false; reason: string }>;
  /** One line in the run's Activity. */
  activity(line: string): void;
  trace?(line: string): void;
}

const where = (c: DisputeCase): string => `${c.finding.file ?? 'a finding'}${c.finding.line ? `:${c.finding.line}` : ''}`;
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}...` : s);

/** The follow-up story, drafted by code from the finding and its ticket (the person edits it in Jira after it is created). */
export function draftStory(c: DisputeCase): StoryDraft {
  const summary = `Follow-up: ${clip(c.finding.problem.replace(/\s+/g, ' ').trim(), 90)}`;
  const description = [
    `Raised while reviewing ${c.key}: a ${c.finding.severity} finding that is real but not worth blocking it.`,
    '',
    `Where: ${where(c)}`,
    `Problem: ${c.finding.problem.trim()}`,
    ...(c.finding.fix.trim() ? [`Suggested fix: ${c.finding.fix.trim()}`] : []),
  ].join('\n');
  return { ticket: c.key, summary, description, consentText: `Create this follow-up story in Jira (a new backlog story, linked in its description to ${c.key})?\n\n${summary}\n\n${description}` };
}

/** What the card shows: the finding, the proposal and why, the three verdicts. */
export function disputeAsk(c: DisputeCase): { ask: DisputeAsk; proposed: DisputeVerdictId; reason: string } {
  const p = proposeVerdict(disputeFeatures(c));
  const notes: Record<DisputeVerdictId, string> = {
    fix_now: 'Goes back to the writer once more',
    follow_up: 'A story is drafted; you are asked again before anything is written to Jira',
    disregard: 'Dropped, with its reason, visible in Activity',
  };
  return {
    proposed: p.verdict,
    reason: p.reason,
    ask: {
      finding: `${where(c)} (${c.finding.severity}): ${c.finding.problem.trim()}`,
      proposed: p.verdict,
      reason: p.reason,
      options: DISPUTE_VERDICTS.map((id) => ({ id, label: VERDICT_LABEL[id], note: notes[id] })),
    },
  };
}

let seq = 0;

export async function settleWithPerson(c: DisputeCase, deps: DisputePersonDeps): Promise<PersonOutcome> {
  const { ask, proposed, reason } = disputeAsk(c);
  let answer: GateAnswer;
  try {
    answer = await deps.ask(ask, c);
  } catch (err) {
    return { kind: 'stop', why: `the question could not be asked (${err instanceof Error ? err.message : String(err)})` };
  }
  // The person's answer, and nothing else: a pick stamped by a person's surface, their plain yes (the proposal), or their own words.
  let verdict: DisputeVerdictId | 'other' | undefined;
  let text: string | undefined;
  if (answer.action === 'pick' && answer.byPerson === true) {
    if (answer.verdict === 'other') {
      text = answer.text?.trim();
      verdict = text ? 'other' : undefined;
    } else verdict = answer.verdict;
  } else if (answer.action === 'approve') verdict = proposed;
  else if (answer.action === 'revise' && answer.instructions.trim()) {
    verdict = 'other';
    text = answer.instructions.trim();
  }
  if (!verdict) return { kind: 'stop', why: 'the question was closed without your answer' };

  const choice = verdict === 'other' ? 'other' : `option:${DISPUTE_VERDICTS.indexOf(verdict) + 1}`;
  await deps.label({ id: `dispute:${c.key}:${Date.now().toString(36)}:${(seq += 1)}`, case: c, choice, ...(verdict === 'other' && text ? { why: text } : {}) }).catch((err: unknown) => deps.trace?.(`[jobs-devagent] dispute: the RLCD label could not be written (${err instanceof Error ? err.message : String(err)})`));

  if (verdict === 'fix_now') return { kind: 'fix_now' };
  if (verdict === 'other') return { kind: 'other', text: text! };
  if (verdict === 'disregard') {
    const why = `you chose Disregard; ${reason}`;
    deps.activity(`Disregarded ${where(c)} (${c.finding.severity}): ${clip(c.finding.problem.replace(/\s+/g, ' ').trim(), 160)}. Reason: ${why}.`);
    return { kind: 'disregard', reason: why };
  }
  // Follow-up story: draft it, ask, and write only on the yes.
  const draft = draftStory(c);
  const yes = await deps.confirmStory(draft).catch(() => false);
  const kept = `${c.key}: ${draft.summary}`;
  if (!yes) {
    deps.activity(`Follow-up story not created (you did not confirm it): ${kept}.`);
    return { kind: 'follow_up', note: 'not created: no consent' };
  }
  if (!deps.createStory) {
    deps.activity(`Follow-up story not created (no Jira writer is available here): ${kept}. The draft: ${clip(draft.description.replace(/\n+/g, ' '), 300)}`);
    return { kind: 'follow_up', note: 'not created: no writer' };
  }
  try {
    const out = await deps.createStory(draft, { via: 'panel-click', text: draft.consentText });
    if (out.ok) {
      deps.activity(`Follow-up story ${out.key ?? '(created)'} created for ${c.key}: ${draft.summary}.`);
      return { kind: 'follow_up', ...(out.key ? { created: out.key } : {}), note: out.summary };
    }
    deps.activity(`Follow-up story not created (${out.reason}): ${kept}. The draft: ${clip(draft.description.replace(/\n+/g, ' '), 300)}`);
    return { kind: 'follow_up', note: `not created: ${out.reason}` };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    deps.activity(`Follow-up story not created (${why}): ${kept}. The draft: ${clip(draft.description.replace(/\n+/g, ' '), 300)}`);
    return { kind: 'follow_up', note: `not created: ${why}` };
  }
}
