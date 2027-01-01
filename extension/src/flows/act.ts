// What each step of a flow does. Every one is the function J.O.B.S already calls for the button of the same name, with that function's own mode lock,
// guards and limits: a flow has no second way to do something. What a function answers is taken by its kind, never read from a sentence. Free of `vscode`.

import type { DoubleCheckResult } from '../acceptance/doubleCheck.js';
import { actionById, type ActionDef } from '../automations/actions.js';
import type { Recipe } from '../automations/model.js';
import type { ActionResult, ExecutorPort, OutputPort } from '../automations/ports.js';
import type { ReviewResult } from '../review/engine.js';
import type { StepResult } from './engine.js';
import { recipeOf, type LineId, type Recipe as WorkRecipe } from './lines.js';
import { checkFlow } from './file.js';
import type { Given } from './state.js';
import { stepDef } from './steps.js';
import type { FlowFile, StepDef, Value } from './types.js';
import { WRITES } from './writes.js';

export interface ActPorts {
  /** The read-only work of the automations of before: same functions, same refusals. */
  reads: ExecutorPort;
  tell: OutputPort;
  review(target: { repo: string; number: number; key: string }): Promise<ReviewResult>;
  /** The ticket a pull request belongs to, from its title or branch. */
  ticketOf(pr: string): Promise<string | undefined>;
  checkTicket(key: string): Promise<DoubleCheckResult>;
  /** The work J.O.B.S does by itself once it began: each is the function behind a button. */
  work: WorkPort;
  /** What writes for others to see (writes.ts). */
  write(def: StepDef, values: Record<string, Value>, at: { run: string; step: string }): Promise<StepResult>;
}

/** A line of work, or one agent's work on a pull request of the person's. */
export type WorkKind = LineId | 'address' | 'fix';
export interface WorkAbout {
  ticket?: string;
  pr?: string;
}
export interface WorkPort {
  /** Begins it, with everything that button refuses. Work that is under way already is not begun twice: that is `ok`. */
  begin(kind: WorkKind, about: WorkAbout, recipe?: WorkRecipe): Promise<{ ok: boolean; why?: string }>;
  /** How it stands. `gone`: nothing of it is there. Undefined: it goes on, or waits for the person. */
  stands(kind: WorkKind, about: WorkAbout, since: number, recipe?: WorkRecipe): Promise<{ over: 'done' | 'failed'; why?: string; credits?: number } | 'gone' | undefined>;
}

const KIND: Readonly<Record<string, WorkKind>> = { 'line.dev': 'dev', 'line.review': 'review', 'line.refine': 'refine', 'do.address': 'address', 'do.fix': 'fix' };
const WAYS: Readonly<Record<string, string>> = { dev: 'then', review: 'then', refine: 'then', address: 'done', fix: 'done' };
const aboutOf = (v: Record<string, Value>, about: Given): WorkAbout => {
  const [ticket, pr] = [v['ticket'] ?? about['ticket'], v['pr'] ?? about['pr']];
  return { ...(typeof ticket === 'string' ? { ticket } : {}), ...(typeof pr === 'string' ? { pr } : {}) };
};
const recipeFor = (kind: WorkKind, flow: FlowFile): WorkRecipe | undefined => (kind === 'address' || kind === 'fix' ? undefined : recipeOf(flow, checkFlow(flow, stepDef).links, kind));

/** How the work an outside step began stands. */
export function settledOf(p: Pick<ActPorts, 'work'>): (def: StepDef, values: Record<string, Value>, at: { since: number; flow: FlowFile; about: Given }) => Promise<StepResult | 'gone' | undefined> {
  return async (def, v, at) => {
    const kind = KIND[def.id];
    if (!kind) return 'gone';
    const s = await p.work.stands(kind, aboutOf(v, at.about), at.since, recipeFor(kind, at.flow));
    return s === undefined || s === 'gone' ? s : { way: s.over === 'done' ? WAYS[kind]! : 'failed', ...(s.why ? { note: s.why } : {}), ...(s.credits ? { credits: s.credits } : {}) };
  };
}

const READS: Readonly<Record<string, string>> = { 'get.my-work': 'fetch-jira-tickets', 'get.standup': 'standup-summary', 'get.docs': 'docs-search', 'get.archive': 'archive-search' };
const TELLS: Readonly<Record<string, Recipe['output']['type']>> = { 'tell.notify': 'notification', 'tell.inbox': 'inbox', 'tell.report': 'report' };
const text = (v: Value | undefined): string => (v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v));
const failed = (note: string): StepResult => ({ way: 'failed', note });

/** What the check of a ticket found, as a person reads it: the verdict first, then each open point. */
function checkText(r: DoubleCheckResult): string {
  return [`${r.key}: ${r.summary.label}`, ...(r.questionsComment.trim() ? [r.questionsComment.trim()] : []), ...(r.degraded ? [`Part of the check could not run: ${r.degraded}`] : [])].join('\n\n');
}

export function actOf(p: ActPorts): (def: StepDef, values: Record<string, Value>, at: { run: string; step: string; flow: FlowFile; about: Given }) => Promise<StepResult> {
  return async (def, v, at) => {
    const read = READS[def.id];
    if (read) {
      const r: ActionResult = await p.reads.run(actionById(read) as ActionDef, Object.fromEntries(Object.entries(v).map(([k, x]) => [k, text(x)])));
      if (r.refused) return failed(r.refused);
      if (r.failed) throw new Error(r.text || `${def.name} gave no answer.`); // it may be the network: the engine tries again
      return { way: 'done', given: { text: r.text } };
    }
    const tell = TELLS[def.id];
    if (tell) {
      // the output only reads the flow's name, id and place
      const as = { id: at.flow.id, name: at.flow.name, output: { type: tell } } as Recipe;
      const where = await p.tell.deliver(as, { text: text(v['text']) }, at.run);
      return { way: 'done', ...(tell === 'report' ? { note: where } : {}) };
    }
    if (WRITES.has(def.id)) return p.write(def, v, at);
    const kind = KIND[def.id];
    if (kind) {
      const r = await p.work.begin(kind, aboutOf(v, at.about), recipeFor(kind, at.flow));
      return r.ok ? { way: WAYS[kind]!, under: true } : failed(`It did not begin: ${r.why ?? 'no reason was given'}.`);
    }
    switch (def.id) {
      case 'do.review-draft': {
        const pr = text(v['pr']);
        const [repo, number] = pr.split('#') as [string, string];
        const key = text(v['ticket']) || (await p.ticketOf(pr));
        if (!key) return failed(`${pr} names no ticket, and a review is made against its ticket.`);
        const r = await p.review({ repo, number: Number(number), key });
        if (r.kind === 'draft') return { way: 'done', given: { review: r.body } };
        return failed('reason' in r ? r.reason : 'message' in r ? r.message : 'The review gave no draft.');
      }
      case 'do.check-ticket':
        return { way: 'done', given: { text: checkText(await p.checkTicket(text(v['ticket']))) } };
      default:
        // a step in the catalogue without its work is a mistake of ours: a test holds the two lists together
        return failed(`"${def.name}" cannot run yet.`);
    }
  };
}

/** The steps that have no work yet (posting arrives with the writes). The page does not offer them, and a flow that has one cannot be switched on. */
export const NOT_YET: ReadonlySet<string> = new Set();
