//

import type { AskSpec } from '../devagent/pipeline/gates.js';
import { techRefinementComment, techRefinementLine, type TechRefinement } from './techRefine.js';

export const REFINE_STAGES = ['context', 'investigate', 'questions', 'draft', 'approve', 'post'] as const;
export type RefineStage = (typeof REFINE_STAGES)[number];
export type RefineProfile = 'dev' | 'po';

export const REFINE_STAGE_LABEL: Readonly<Record<RefineStage, string>> = { context: 'Context', investigate: 'Investigate', questions: 'Questions', draft: 'Draft', approve: 'Approve', post: 'Post' };
/** The pill of a Running refinement row at each stage. */
export const REFINE_STAGE_PILL: Readonly<Record<RefineStage, string>> = { context: 'Gathering', investigate: 'Investigating', questions: 'Asking', draft: 'Drafting', approve: 'Approving', post: 'Posting' };

export const isRefineStage = (v: unknown): v is RefineStage => typeof v === 'string' && (REFINE_STAGES as readonly string[]).includes(v);

/** What a work record keeps of its refinement run. */
export interface RefineState {
  profile: RefineProfile;
  stage: RefineStage;
  /** How it ended: posted on the ticket, ended without a post (the person chose not to, or nothing to post), or failed. */
  outcome?: 'posted' | 'not-posted' | 'failed';
}

/** The refinement's bar: done up to its stage, the stage itself current (or waiting on the person), the rest to do; an ending marks the last one. */
export function refineBar(r: RefineState, waiting: boolean): { name: string; id: string; state: 'done' | 'current' | 'todo' | 'failed' | 'waiting' }[] {
  const at = REFINE_STAGES.indexOf(r.stage);
  return REFINE_STAGES.map((s, n) => ({
    name: REFINE_STAGE_LABEL[s],
    id: s,
    state: r.outcome === 'posted' ? 'done' : n < at ? 'done' : n > at ? 'todo' : r.outcome === 'failed' ? 'failed' : r.outcome === 'not-posted' ? 'done' : waiting ? 'waiting' : 'current',
  }));
}

/** The option ids of the Approve question. */
export const REFINE_POST_OPTIONS = { post: 'post', change: 'change', skip: 'skip' } as const;

/** The Approve question of a technical refinement: the comment as it will be posted, and its answers. The person's pick is the consent. "Change
 * it first" is the card's Send back with instructions (devagent/pipeline/question.ts), with the words written in its box. */
export function refinePostAsk(t: TechRefinement, label?: string): AskSpec {
  return {
    question: `Post the technical refinement on ${t.key}?`,
    context: `${techRefinementLine(t)}.\n\nThe comment, as it will be posted (marked "Written by J.O.B.S")${label ? `; the ${label} label comes off with it` : ''}:\n\n${techRefinementComment(t)}`,
    options: [
      { id: REFINE_POST_OPTIONS.post, label: 'Post it', does: `posts this comment on ${t.key}${label ? ` and takes the ${label} label off` : ''}: the product owner sees it as refined`, recommended: true },
      { id: REFINE_POST_OPTIONS.skip, label: 'Do not post it', does: 'nothing is posted; the refinement stays in the chat' },
    ],
    select: 'one',
    kind: 'validation',
  };
}

/** What the agent is told when its technical refinement starts: the stages, and how each is done. */
export function techRefineStartText(key: string): string {
  return [
    `The refinement pipeline of ${key} is running (Context, Investigate, Questions, Draft, Approve, Post); the cockpit shows its stages. It is a refinement: no edits, branches, commits or Jira writes of your own.`,
    `Context: read the handoff (jobsHandoffContext) and the ticket with its comments and links (jobsJiraRead ${key}).`,
    "Investigate, read only: restate the ticket's intended goal, then check the architecture, the code structure, the edge cases the design brings, blockers and dependencies, prior work needed first, risks, how it is tested, feasibility and a rough size. Use the code (search and read), jobsDocsSearch, jobsConfluenceSearch and jobsArchiveSearch.",
    'Questions: settle yourself what the code and the docs can settle; ask the person each of the rest with jobsAsk (context, question, options, your recommendation). Questions for the product owner are about the goal only, worded for a non-technical person.',
    `Draft: record the refinement with jobsTechRefinement (ticketKey ${key}). J.O.B.S then asks the person whether to post it (Approve) and posts it once they say so (Post). If they want it changed, change it and record it again.`,
  ].join('\n');
}

/** What the PO refinement's stages are, as its engine moves through them (backlog/refiner.ts): Context and Investigate while the checker runs. */
export function poStageOf(e: 'start' | 'checked' | 'asking' | 'writing' | 'done'): RefineStage {
  return e === 'start' ? 'context' : e === 'checked' ? 'draft' : e === 'asking' ? 'approve' : e === 'writing' ? 'post' : 'post';
}

/**
 * How a refinement row ends when the dispatch did not start a job: a failed or cancelled dispatch is `failed`; a `held` one (the chat is waiting on the person, or still holds
 * the same unanswered job) sent nothing, so the row that was just opened as Running has no job behind it and ends, saying why. Undefined: the job is placed, the row goes on.
 */
export function refineDispatchEnd(out: { status?: string; message?: string }): { outcome: 'failed' | 'not-posted'; text: string } | undefined {
  if (out.status === 'error' || out.status === 'cancelled') return { outcome: 'failed', text: out.message ?? 'the refinement could not be started' };
  if (out.status === 'held') return { outcome: 'not-posted', text: `not sent: ${out.message ?? 'the chat is waiting on you'}. Press Refine again once it is answered` };
  return undefined;
}
