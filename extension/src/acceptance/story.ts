//

import { readIssue } from '../live/issueShape.js';
import type { JiraRawIssue } from '../jira/types.js';
import { confidenceLevel, sourceTag, type AccItem, type AccResult, type AccTried, type ConfidenceLevel, type SourceTag } from './extract.js';
import type { DoubleCheckResult, RelatedPr } from './doubleCheck.js';

// --- The issue as the story reads it ---------------------------------------------------------------------------------------

export interface StoryIssue {
  key: string;
  summary: string;
  type: string;
  status: string;
  reporter: string;
  assignee: string | null;
  /** Markdown (the Jira client converted the wiki). */
  description: string;
  /** The Jira page of the ticket, when the client gave one. */
  url?: string;
  /** The parent epic or story key, when there is one. */
  parent?: string;
  labels: string[];
}

/** The fields the story needs, beside any acceptance criteria field ids. */
export const STORY_FIELDS: readonly string[] = ['summary', 'description', 'status', 'issuetype', 'reporter', 'assignee', 'labels', 'parent'];

function nameOf(value: unknown): string {
  if (typeof value === 'string') return value;
  const o = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const n = typeof o.displayName === 'string' ? o.displayName : typeof o.name === 'string' ? o.name : '';
  return n;
}

function fieldOf(issue: Record<string, unknown>, name: string): unknown {
  const flat = issue[name];
  if (flat !== undefined && flat !== null) return flat;
  return ((issue.fields && typeof issue.fields === 'object' ? issue.fields : {}) as Record<string, unknown>)[name];
}

export function readStoryIssue(raw: JiraRawIssue): StoryIssue {
  const view = readIssue(raw);
  const parent = fieldOf(raw, 'parent') as { key?: unknown } | undefined;
  const assignee = nameOf(fieldOf(raw, 'assignee'));
  return {
    key: typeof raw.key === 'string' ? raw.key : '',
    summary: view.summary,
    type: nameOf(fieldOf(raw, 'issuetype')) || 'Issue',
    status: view.status || 'Unknown',
    reporter: nameOf(fieldOf(raw, 'reporter')) || 'unknown',
    assignee: assignee || null,
    description: view.description,
    ...(typeof raw.url === 'string' && raw.url ? { url: raw.url } : {}),
    ...(parent && typeof parent.key === 'string' ? { parent: parent.key } : {}),
    labels: view.labels,
  };
}

// --- "Before you start" hints ----------------------------------------------------------------------------------------------

export type HintKind = 'questions' | 'not-refined' | 'no-criteria' | 'proposed-criteria' | 'related-pr' | 'double-check' | 'clear';
export type HintAction = 'refine' | 'answer-questions' | 'double-check' | 'propose-criteria' | 'open-pr';

export interface StartHint {
  id: string;
  kind: HintKind;
  /** attention = yellow, info = neutral, good = green. */
  level: 'attention' | 'info' | 'good';
  /** Size encodes priority: the loudest hint first and large. */
  size: 'large' | 'normal' | 'small';
  text: string;
  action?: HintAction;
  /** For `open-pr`. */
  ref?: { repo: string; number: number };
}

export interface RefineInfo {
  state: 'refined' | 'open' | 'not-refined';
  open: number;
  label: string;
}

export interface HintInput {
  refine?: RefineInfo;
  relatedPrs?: readonly RelatedPr[];
  doubleCheck?: DoubleCheckResult;
}

const ORDER: Record<StartHint['size'], number> = { large: 0, normal: 1, small: 2 };

export function buildStartHints(acc: AccResult, input: HintInput = {}): StartHint[] {
  const hints: StartHint[] = [];
  const r = input.refine;
  if (r?.state === 'open') hints.push({ id: 'refine-open', kind: 'questions', level: 'attention', size: 'large', text: `${r.open} open question${r.open === 1 ? '' : 's'} from the backlog refinement`, action: 'answer-questions' });
  else if (r?.state === 'not-refined') hints.push({ id: 'not-refined', kind: 'not-refined', level: 'info', size: 'normal', text: 'Not refined yet: ambiguities have not been looked for', action: 'refine' });
  if (acc.source === 'none') hints.push({ id: 'no-criteria', kind: 'no-criteria', level: 'attention', size: 'normal', text: 'No acceptance criteria are written on this ticket', ...(acc.canDeduce ? { action: 'propose-criteria' as const } : {}) });
  else if ((acc.source === 'deduced' || acc.source === 'code') && !acc.confirmed) hints.push({ id: 'proposed', kind: 'proposed-criteria', level: 'attention', size: 'normal', text: `The criteria below are ${acc.source === 'deduced' ? 'proposed by AI' : 'inferred from the code'}: confirm them before relying on them` });
  for (const p of input.relatedPrs ?? []) hints.push({ id: `pr-${p.repo}#${p.number}`, kind: 'related-pr', level: 'info', size: 'normal', text: `Pull request #${p.number} already names this ticket: ${p.title}`, action: 'open-pr', ref: { repo: p.repo, number: p.number } });
  const d = input.doubleCheck;
  if (d) hints.push({ id: 'double-check', kind: d.summary.level === 'questions' ? 'questions' : 'clear', level: d.summary.tone === 'warn' ? 'attention' : 'good', size: d.summary.weight === 'large' ? 'large' : 'small', text: d.summary.label });
  else hints.push({ id: 'double-check-offer', kind: 'double-check', level: 'info', size: 'small', text: 'Double-check before starting: ambiguities, an implementation preview and a test plan', action: 'double-check' });
  return hints.map((h, i) => ({ h, i })).sort((a, b) => ORDER[a.h.size] - ORDER[b.h.size] || a.i - b.i).map((x) => x.h);
}

// --- The Criteria tab ---------------------------------------------------------------------------------------------------------

export interface CriterionRow {
  id: string;
  text: string;
  done?: boolean;
  /** (c) from the double-check: the suggested test, one line. */
  testLine?: string;
  /** (b): why this criterion cannot be tested as written. */
  untestable?: string;
  /** (a): the questions that are about this criterion. */
  questions: string[];
}

export interface CriteriaTabData {
  key: string;
  empty: boolean;
  source: AccResult['source'];
  /** Absent when empty. */
  tag?: SourceTag;
  confidence: number;
  confidenceLevel: ConfidenceLevel;
  /** "4 criteria from the Acceptance Criteria field". */
  headline: string;
  /** A warning when the criteria are not the ticket's own. */
  caution?: string;
  rows: CriterionRow[];
  /** Questions about the story as a whole (not one criterion), from the double-check. */
  generalQuestions: string[];
  /** Where it looked, in order, for the "where I looked" line. */
  looked: { label: string; found: number }[];
  actions: {
    /** Ask the summary model to propose criteria (a model request). */
    propose: boolean;
    /** The criteria are a proposal: the person confirms, edits or drops them. Nothing is written to Jira until they ask. */
    needsConfirmation: boolean;
  };
  /** The double-check the rows carry, when one has run. */
  doubleCheck?: { at: number; open: number; label: string };
}

const TRIED_LABEL: Record<AccTried['source'], string> = { field: 'the Acceptance Criteria field', description: 'the description', checklist: 'a checklist', deduced: 'a model reading the description', code: 'the code and the ticket\'s intent' };

export function buildCriteriaTab(key: string, acc: AccResult, dc?: DoubleCheckResult): CriteriaTabData {
  const plan = new Map((dc?.testPlan ?? []).map((t) => [t.criterionId, t.line]));
  const bad = new Map((dc?.preview.untestable ?? []).flatMap((u) => (u.criterionId ? [[u.criterionId, u.why] as const] : [])));
  const questionsFor = (id: string): string[] => (dc?.findings ?? []).filter((f) => f.criterionId === id).map((f) => f.text);
  const tag = acc.source === 'none' ? undefined : sourceTag(acc.source, acc.via);
  const rows: CriterionRow[] = acc.items.map((i: AccItem) => ({
    id: i.id,
    text: i.text,
    ...(i.done !== undefined ? { done: i.done } : {}),
    ...(plan.has(i.id) ? { testLine: plan.get(i.id)! } : {}),
    ...(bad.has(i.id) ? { untestable: bad.get(i.id)! } : {}),
    questions: questionsFor(i.id),
  }));
  const n = acc.items.length;
  const headline =
    acc.source === 'none'
      ? 'No acceptance criteria written down'
      : acc.source === 'field'
        ? `${n} criteri${n === 1 ? 'on' : 'a'} from the ${acc.via ?? 'acceptance criteria'} field`
        : acc.source === 'description'
          ? `${n} criteri${n === 1 ? 'on' : 'a'} from the description`
          : acc.source === 'checklist'
            ? `${n} checklist item${n === 1 ? '' : 's'}`
            : acc.source === 'deduced'
              ? `${n} proposed criteri${n === 1 ? 'on' : 'a'}`
              : `${n} criteri${n === 1 ? 'on' : 'a'} inferred from the code`;
  return {
    key,
    empty: acc.items.length === 0,
    source: acc.source,
    ...(tag ? { tag } : {}),
    confidence: acc.confidence,
    confidenceLevel: confidenceLevel(acc.confidence),
    headline,
    ...(tag && tag.trust !== 'ticket' && !acc.confirmed ? { caution: tag.detail } : {}),
    rows,
    generalQuestions: (dc?.findings ?? []).filter((f) => !f.criterionId).map((f) => f.text),
    looked: acc.tried.map((t) => ({ label: TRIED_LABEL[t.source] + (t.via ? ` (${t.via})` : ''), found: t.found })),
    actions: { propose: acc.source === 'none' && acc.canDeduce, needsConfirmation: (acc.source === 'deduced' || acc.source === 'code') && !acc.confirmed },
    ...(dc ? { doubleCheck: { at: dc.at, open: dc.summary.open, label: dc.summary.label } } : {}),
  };
}

// --- The story ----------------------------------------------------------------------------------------------------------------

export interface TicketStory {
  key: string;
  summary: string;
  type: string;
  status: string;
  reporter: string;
  assignee: string | null;
  description: string;
  url?: string;
  parent?: string;
  criteria: CriteriaTabData;
  /** Largest first. */
  beforeYouStart: StartHint[];
  /** The double-check, when one is cached for this exact story. */
  doubleCheck?: DoubleCheckResult;
}

export function buildTicketStory(issue: StoryIssue, acc: AccResult, hints: HintInput = {}): TicketStory {
  return {
    key: issue.key,
    summary: issue.summary,
    type: issue.type,
    status: issue.status,
    reporter: issue.reporter,
    assignee: issue.assignee,
    description: issue.description,
    ...(issue.url ? { url: issue.url } : {}),
    ...(issue.parent ? { parent: issue.parent } : {}),
    criteria: buildCriteriaTab(issue.key, acc, hints.doubleCheck),
    beforeYouStart: buildStartHints(acc, hints),
    ...(hints.doubleCheck ? { doubleCheck: hints.doubleCheck } : {}),
  };
}
