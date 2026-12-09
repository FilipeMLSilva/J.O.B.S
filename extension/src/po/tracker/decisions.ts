// The PO's decision kinds, on Dev's decision type (queue/states.ts `DecisionInput`): a question with options (single choice) or
// checkboxes (multi), answered through the existing decision path and, from the chat, through the PO action tools ("Answer in chat"). Nothing
// here renders anything in Copilot: the chat only ever sees a tool's text. Free of `vscode`.
//   po-gap          one gap of a draft: Yes / No / I don't know, research it (or a typed answer)
//   po-grouped-gap  one question for several items of a batch; `appliesTo` is the checkbox list of the items it applies to
//   po-change       someone changed a ticket: Keep / Revert
//   po-classify     pick the type / epic / labels / components (epic single choice; labels and components checkboxes)

import type { DecisionInput, DecisionOption } from '../../queue/states.js';
import { pillOfKind } from './pill.js';
import type { TrackerItem } from './types.js';

export const GAP_OPTIONS: readonly DecisionOption[] = [
  { id: 'yes', label: 'Yes' },
  { id: 'no', label: 'No' },
  { id: 'research', label: "I don't know, research it" },
];
export const CHANGE_OPTIONS: readonly DecisionOption[] = [
  { id: 'keep', label: 'Approve' },
  { id: 'revert', label: 'Disapprove' },
];

export type ClassifyField = 'type' | 'epic' | 'labels' | 'components';

export const gapDecisionId = (draftId: string, gapId: string, grouped = false): string => `${grouped ? 'po-grouped-gap' : 'po-gap'}:${draftId}:${gapId}`;
export const changeDecisionId = (key: string, changeId: string): string => `po-change:${key}:${changeId}`;
export const classifyDecisionId = (key: string, field: ClassifyField): string => `po-classify:${key}:${field}`;

export function gapDecision(a: { draftId: string; gapId: string; question: string; at: number; options?: readonly DecisionOption[] }): DecisionInput {
  return { id: gapDecisionId(a.draftId, a.gapId), key: a.draftId, text: a.question, kind: 'po-gap', at: a.at, options: a.options ?? GAP_OPTIONS, multi: false };
}

export function groupedGapDecision(a: { batch: string; gapId: string; question: string; appliesTo: readonly string[]; at: number; options?: readonly DecisionOption[] }): DecisionInput {
  return { id: gapDecisionId(a.batch, a.gapId, true), key: a.batch, text: `${a.question} (applies to ${a.appliesTo.length} items)`, kind: 'po-grouped-gap', at: a.at, options: a.options ?? GAP_OPTIONS, multi: false, appliesTo: [...a.appliesTo] };
}

export function changeDecision(a: { key: string; changeId: string; by: string; field: string; at: number }): DecisionInput {
  return { id: changeDecisionId(a.key, a.changeId), key: a.key, text: `${a.by} changed the ${a.field}.`, kind: 'po-change', at: a.at, options: CHANGE_OPTIONS, multi: false };
}

export function classifyDecision(a: { key: string; field: ClassifyField; choices: readonly DecisionOption[]; at: number }): DecisionInput {
  const word = { type: 'the type', epic: 'the epic', labels: 'the labels', components: 'the components' }[a.field];
  return { id: classifyDecisionId(a.key, a.field), key: a.key, text: `Pick ${word} for ${a.key}.`, kind: 'po-classify', at: a.at, options: a.choices, multi: a.field === 'labels' || a.field === 'components' };
}

/** The text the chat reads (the `focus` tool): the question, its options as a list, and which tool answers it. Plain words, no markup. */
export function describeDecision(d: DecisionInput): string {
  const how =
    d.kind === 'po-change'
      ? 'Answer with jobs_poKeepChange or jobs_poRevertChange.'
      : d.kind === 'po-classify'
        ? `Answer with ${d.multi ? 'jobs_poSetLabels or jobs_poSetComponents (several may be picked)' : 'jobs_poSetEpic (one choice)'}.`
        : 'Answer with jobs_poAnswerGap.';
  const opts = (d.options ?? []).map((o) => `${d.multi ? '[ ]' : '-'} ${o.label}`).join('; ');
  const applies = d.appliesTo?.length ? ` It applies to: ${d.appliesTo.join(', ')} (tick the ones the answer covers).` : '';
  return `Needs your decision: ${d.text}${opts ? ` Options: ${opts}.` : ''}${applies} ${how}`;
}

/** A decision as a Needs you row. */
export function decisionItem(d: DecisionInput): TrackerItem {
  const kind = d.kind === 'po-gap' || d.kind === 'po-grouped-gap' ? 'gap' : d.kind === 'po-change' ? 'changed' : 'decision';
  const at = d.at ?? 0;
  return {
    id: `needs-you:${d.key}`,
    group: 'needs-you',
    kind,
    key: d.key,
    project: d.key.replace(/-[^-]*$/, ''),
    title: d.text,
    ...pillOfKind(kind),
    detail: d.text,
    priority: 0.5,
    since: at,
    updatedAt: at,
    decision: d,
  };
}
