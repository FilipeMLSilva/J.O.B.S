// S4: the Board's actions, one registry entry each (command + chat tool + panel act, like every PO action): open the Board, move a ticket along the lifecycle, untag Refine by
// Devs, close a ticket (done or duplicate), and dispatch an agent to draft from a source. A handler is a short function over the ports; every Jira write is `ports.writer.apply`,
// the ONE writer, after the person's yes for exactly the text shown. Tag and mark-refined/ready stay in actions.ts' list (they were S0's); their operation builder lives here.
//
// HARDLINE 3 (never close or duplicate work in flight) is enforced in `closeTicket`'s handler, over the guard port, FRESH at write time: the menu's earlier answer is only for
// the person's eyes, so a change in between (a branch pushed, a PR opened, the ticket picked up) refuses the write in words.

import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { PoRefuse } from './refuse.js';
import type { ParamSpec, PoActionDef, PoActionPorts, PoHandlerContext, PoLifecycleConfig, PoParams, PoWriteOp } from './types.js';
import { personsYes } from './createActions.js';
import { hardlines } from '../../hardlines/index.js';
import { backlogReadyGate, sectionText } from './readyGate.js';

const KEY: ParamSpec = { type: 'string', required: true, description: 'The Jira ticket key, for example SHOP-41.', maxLength: 40 };
const str = (p: PoParams, name: string): string => String(p[name] ?? '');
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d{1,9}$/;

export const MOVE_STAGES = ['refining', 'readyForCheck', 'backlogReady'] as const;
export type MoveStage = (typeof MOVE_STAGES)[number];
const STAGE_WORD: Readonly<Record<MoveStage, string>> = { refining: 'Refine by Devs', readyForCheck: 'Refined', backlogReady: 'Ready' };

/**
 * The lifecycle write for one step. `devsRefined` is the person's word that the developers refined the ticket: ONLY then is the Refine by Devs tag removed with the move on.
 * A tag is never taken off silently. Statuses mode: one status transition (the step's own status); a step with no status of its own is refused in words by the writer.
 */
export function lifecycleOp(ports: PoActionPorts, key: string, step: 'tag' | 'untag' | 'refining' | 'refined' | 'ready', devsRefined = false): PoWriteOp {
  const op = lifecycleOpRaw(ports.lifecycle(), key, step, devsRefined);
  // An empty name is a stage that is off (no PO check): never written
  return op.kind === 'lifecycle' ? { ...op, add: op.add.filter(Boolean), remove: op.remove.filter(Boolean) } : op;
}

function lifecycleOpRaw(c: PoLifecycleConfig, key: string, step: 'tag' | 'untag' | 'refining' | 'refined' | 'ready', devsRefined: boolean): PoWriteOp {
  const out = devsRefined ? [c.refineByDevs] : [];
  if (step === 'tag') return { kind: 'lifecycle', key, mode: c.mode, add: [c.refineByDevs], remove: [c.poCheck, c.backlogReady] };
  if (step === 'untag') return { kind: 'lifecycle', key, mode: c.mode, add: [], remove: [c.refineByDevs] };
  if (step === 'refining') return { kind: 'lifecycle', key, mode: c.mode, add: [], remove: [c.poCheck, c.backlogReady, ...out] };
  if (step === 'refined') return { kind: 'lifecycle', key, mode: c.mode, add: [c.poCheck], remove: [c.backlogReady, ...out] };
  return { kind: 'lifecycle', key, mode: c.mode, add: [c.backlogReady], remove: [c.poCheck, ...out] };
}

/**
 * The writes of Mark as Ready, ONE for every way to Ready (the tracker, the panel, the Board, its menu): the
 * board's Ready column when the ticket is not there yet (a status change), then the Refine by Devs (and PO check) labels off; a board with no Ready
 * column: the Backlog ready mark. The developers' refinement is then read: it leaves Needs you. Returns where it went, in words.
 */
export async function markReadyWrites(ctx: PoHandlerContext, key: string): Promise<string> {
  const c = ctx.ports.lifecycle();
  const move = ctx.ports.readyMove?.(key);
  const labels = [c.refineByDevs, c.poCheck].filter(Boolean);
  if (move && !move.already) await writeOp(ctx, { kind: 'lifecycle', key, mode: 'statuses', add: [move.to], remove: [] });
  const moved = !!move && !move.already;
  if (c.mode === 'labels') {
    const remove = (move ? [...labels, c.backlogReady] : labels).filter(Boolean);
    try {
      await writeOp(ctx, { kind: 'lifecycle', key, mode: 'labels', add: move ? [] : [c.backlogReady], remove });
    } catch (err) {
      // two writes: the ticket has moved already, so "it failed" alone would be untrue; the next press only takes the labels off
      if (!moved || !(err instanceof PoRefuse)) throw err;
      throw new PoRefuse('failed', `${key} moved to ${move.to}, but its refinement label could not be taken off, so it still reads as waiting for the developers. Press Mark as Ready again to take it off. ${err.message}`);
    }
  } else if (!move) await writeOp(ctx, lifecycleOp(ctx.ports, key, 'ready', true));
  ctx.ports.state.acknowledge(key, 'up');
  return move ? (move.already ? 'It was in the Ready column already.' : `It moved to ${move.to}.`) : 'No watched board has a Ready column for it, so it carries the Backlog ready mark.';
}

async function writeOp(ctx: PoHandlerContext, op: PoWriteOp): Promise<string> {
  const consent = ctx.call.consent;
  if (!consent) throw new PoRefuse('no-consent', 'The person has not said yes, so nothing was written.');
  const out = await ctx.ports.writer.apply(op, consent);
  if (out.kind === 'refused') throw new PoRefuse('failed', out.reason);
  if (out.kind === 'failed') throw new PoRefuse('failed', `Jira did not take it: ${out.message}`);
  return out.summary;
}

const moveText = (p: PoParams): string => {
  const stage = str(p, 'stage') as MoveStage;
  return `Move ${str(p, 'key')} to ${STAGE_WORD[stage] ?? str(p, 'stage')}${p.devsRefined === true ? '; the developers refined it, so the Refine by Devs tag is removed' : ''}`;
};

const closeText = (p: PoParams): string => (str(p, 'how') === 'duplicate' ? `Close ${str(p, 'key')} as a duplicate of ${str(p, 'duplicateOf')} (a comment naming ${str(p, 'duplicateOf')}, the close with Jira's Duplicate resolution, and the ticket linked to ${str(p, 'duplicateOf')} as a duplicate)` : `Close ${str(p, 'key')} as done in Jira`);

export const BOARD_ACTIONS: readonly PoActionDef[] = [
  {
    id: 'openBoard',
    title: 'Open the Board',
    kind: 'nav',
    description: 'Open the Board of a project in the PO panel: the lifecycle columns (Drafts, Ready to create, Refine by Devs, Refined, Ready), swimlanes and quick actions. Navigation only: nothing is written.',
    params: { project: { type: 'string', description: 'The Jira project key, for example SHOP. Leave out for the first configured project.', maxLength: 20 } },
    confirm: (p) => `Open the Board${str(p, 'project') ? ` of ${str(p, 'project')}` : ''} in the panel`,
    async handler(p, { ports }) {
      if (!ports.view.openBoard) throw new PoRefuse('failed', 'The Board is not available in this window yet.');
      const said = await ports.view.openBoard(str(p, 'project').toUpperCase() || undefined);
      return { message: said, echo: `You opened the Board${str(p, 'project') ? ` of ${str(p, 'project')}` : ''}`, filled: 'Board' };
    },
  },
  {
    id: 'moveTicket',
    title: 'Move a ticket',
    kind: 'write',
    description:
      "Move a ticket along the lifecycle: refining (back to Refine by Devs: the tag goes on), readyForCheck (Refined: the developers refined it) or backlogReady (Ready: the board's Ready column, as Mark as Ready). Forward or back. Writes to Jira (a label write, or a status change): the person is asked first.",
    params: {
      key: KEY,
      stage: { type: 'string', required: true, description: 'The stage to move to.', oneOf: MOVE_STAGES },
      devsRefined: { type: 'boolean', description: 'True only when the person says the developers refined the ticket; then the Refine by Devs tag is removed. Left out, the tag stays.' },
    },
    confirm: moveText,
    // a move to Ready is Mark as Ready (the same gate): the yes names the "PO Research" section that goes with it
    describe: (p, ports) => `${moveText(p)}${str(p, 'stage') === 'backlogReady' && ports.research?.section?.(str(p, 'key')) ? `.${sectionText(ports, str(p, 'key'))}` : ''}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      const stage = str(p, 'stage') as MoveStage;
      if (!KEY_RE.test(key)) throw new PoRefuse('invalid', `${key} is not a Jira ticket key. A draft is not in Jira yet, so there is nothing to move.`);
      const c = ctx.ports.lifecycle();
      if (stage === 'refining' && c.mode === 'statuses') throw new PoRefuse('invalid', 'In statuses mode a move back to Refine by Devs needs a status of its own, and none is named in the settings, so nothing was moved. Move it in Jira.');
      const step = stage === 'refining' ? 'refining' : stage === 'readyForCheck' ? 'refined' : 'ready';
      if (stage === 'backlogReady') {
        // ONE gate for every way to Ready (Mark as Ready, the Board's button, its menu, the moved-back card): the Definition of Ready, then the research section, then the move
        const section = await backlogReadyGate(ctx.ports, key);
        if (section) await writeOp(ctx, { kind: 'researchSection', key, section });
        const where = await markReadyWrites(ctx, key);
        return { message: `${key} is Ready for development. ${where}`, echo: `You moved ${key} to Ready in the panel`, key, filled: 'Lifecycle' };
      }
      // Back to Refine by Devs puts the tag on (the developers refine it again)
      await writeOp(ctx, stage === 'refining' && c.mode === 'labels' ? lifecycleOp(ctx.ports, key, 'tag') : lifecycleOp(ctx.ports, key, step, p.devsRefined === true));
      return { message: `${key} is now in ${STAGE_WORD[stage]}.`, echo: `You moved ${key} to ${STAGE_WORD[stage]} in the panel`, key, filled: 'Lifecycle' };
    },
  },
  {
    id: 'untagRefineByDevs',
    title: 'Untag Refine by Devs',
    kind: 'write',
    description: 'Take the Refine by Devs tag off a ticket: Dev mode then no longer lists it as needing refinement. Writes to Jira (a label): the person is asked first.',
    params: { key: KEY },
    confirm: (p) => `Take the Refine by Devs tag off ${str(p, 'key')}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      if (ctx.ports.lifecycle().mode === 'statuses') throw new PoRefuse('invalid', 'In statuses mode Refine by Devs is a status, not a tag, so there is nothing to take off. Move the ticket instead.');
      await writeOp(ctx, lifecycleOp(ctx.ports, key, 'untag'));
      return { message: `${key} no longer needs the developers' refinement.`, echo: `You took the Refine by Devs tag off ${key} in the panel`, key, filled: 'Lifecycle' };
    },
  },
  {
    id: 'closeTicket',
    title: 'Close a ticket',
    kind: 'write',
    description:
      'Close a ticket as done, or as a duplicate of another (a comment naming it, the Duplicate resolution of Jira, and a Duplicate link to the original). REFUSED, whatever the person says, when the work is in flight: the ticket is In Progress or In Review, has a branch with commits, has an open pull request, or has an active J.O.B.S run. That is checked again right before the write. Writes to Jira: the person is asked first.',
    params: {
      key: KEY,
      how: { type: 'string', required: true, description: 'done, or duplicate.', oneOf: ['done', 'duplicate'] },
      duplicateOf: { type: 'string', description: 'The key of the ticket this one duplicates (when how is duplicate).', maxLength: 40 },
    },
    confirm: closeText,
    async handler(p, ctx) {
      const key = str(p, 'key');
      const how = str(p, 'how') === 'duplicate' ? 'duplicate' : 'done';
      const of = str(p, 'duplicateOf').toUpperCase();
      if (DRAFT_NUMBER_RE.test(key) || !KEY_RE.test(key)) throw new PoRefuse('invalid', `${key} is a draft, not a Jira ticket: nothing to close. Discard the draft instead.`);
      if (how === 'duplicate') {
        if (!KEY_RE.test(of)) throw new PoRefuse('invalid', 'Say which ticket it duplicates, for example SHOP-12. Nothing was closed.');
        if (of === key.toUpperCase()) throw new PoRefuse('invalid', 'A ticket cannot be a duplicate of itself. Nothing was closed.');
      }
      // HARDLINE 3, fresh at write time. No guard port = nothing can say the work is not in flight, so nothing is closed.
      // B2: a hardline RULE (hardlines/registry.ts `close-in-flight-safeguard`): Enforce by default; Warn lets the close go ahead, with the reason on an amber line.
      if (!ctx.ports.guard) {
        if (hardlines.check('close-in-flight-safeguard', `${key}: no way to check whether its work is in flight in this window`) === 'refuse') throw new PoRefuse('failed', 'J.O.B.S cannot check whether work on this ticket is in flight in this window, so it was not closed.');
      } else {
        const g = await ctx.ports.guard.check(key);
        if (!g.ok && hardlines.check('close-in-flight-safeguard', `${key}: ${g.why}`) === 'refuse') throw new PoRefuse('failed', `${key} was not closed: ${g.why}`);
      }
      const done = await writeOp(ctx, { kind: 'close', key, how, ...(how === 'duplicate' ? { duplicateOf: of } : {}) });
      return { message: `${key} is closed (${done}).`, echo: `You closed ${key}${how === 'duplicate' ? ` as a duplicate of ${of}` : ' as done'} in the panel`, key, filled: 'Lifecycle' };
    },
  },
  {
    id: 'dispatchDraft',
    title: 'Dispatch an agent to draft',
    kind: 'local',
    description:
      "Draft tickets from a source: pasted text, a Jira ticket key, or a Confluence page. The text is split into tickets (at most 25) and ONE agent drafts each, one model call per ticket and section, each seeing only its own ticket. The drafts stay on this machine (Drafts, then PO check when complete): nothing reaches Jira. The number of model calls is said before anything starts; the person is asked first.",
    params: {
      source: { type: 'string', required: true, description: 'text, ticket or page.', oneOf: ['text', 'ticket', 'page'] },
      ref: { type: 'string', required: true, description: 'The pasted text (source text), the ticket key (source ticket) or the Confluence page address or id (source page).', maxLength: 10500 },
      project: { type: 'string', description: 'The Jira project key for the drafts. Leave out for the first configured project.', maxLength: 20 },
      label: { type: 'string', description: 'What the source is, in words (for example "Confluence: Returns policy"). Optional.', maxLength: 80 },
      research: { type: 'boolean', description: 'Also research every drafted ticket (one run each, read only) so Propose reads what the code, the docs and Jira say. Default: true when research is available.' },
    },
    consentWhen: () => true,
    confirm: (p) => `Dispatch an agent to draft tickets from ${str(p, 'source') === 'text' ? 'the pasted text' : `${str(p, 'source') === 'page' ? 'the Confluence page' : 'the Jira ticket'} ${str(p, 'ref')}`}. Nothing goes to Jira`,
    describe(p, ports) {
      const base = `Dispatch an agent to draft tickets from ${str(p, 'source') === 'text' ? 'the pasted text' : `${str(p, 'source') === 'page' ? 'the Confluence page' : 'the Jira ticket'} ${str(p, 'ref')}`}. Nothing goes to Jira`;
      if (str(p, 'source') !== 'text' || !ports.batches) return base;
      const plan = ports.batches.plan(str(p, 'ref'));
      return plan.ok ? `${base}: ${plan.lines} ticket${plan.lines === 1 ? '' : 's'}, up to ${(plan.lines ?? 0) * 2} model calls (one per ticket and section)${p.research !== false && ports.research ? `, plus ${plan.lines} research run${plan.lines === 1 ? '' : 's'} (one per ticket, ${plan.lines} model request${plan.lines === 1 ? '' : 's'})` : ''}` : base;
    },
    async handler(p, ctx) {
      const b = ctx.ports.batches;
      if (!b) throw new PoRefuse('failed', 'Drafting from a source is not available in this window yet, so nothing was done.');
      const source = str(p, 'source') as 'text' | 'ticket' | 'page';
      const project = str(p, 'project').toUpperCase() || undefined;
      if (project && !b.projects().includes(project)) throw new PoRefuse('invalid', `${project} is not one of the configured projects (${b.projects().join(', ') || 'none yet: set jobs.po.projects'}).`);
      let text = str(p, 'ref');
      let label: string | undefined = str(p, 'label') || undefined;
      if (source !== 'text') {
        if (!ctx.ports.sources) throw new PoRefuse('failed', 'Reading a Jira ticket or a Confluence page is not available in this window yet, so nothing was done.');
        const r = await ctx.ports.sources.read(source, str(p, 'ref'));
        if (!r.ok || !r.text) throw new PoRefuse('failed', r.message);
        text = r.text;
        label = label ?? r.label;
      }
      const plan = b.plan(text);
      if (!plan.ok) throw new PoRefuse('invalid', plan.message);
      // The person's yes covers the count: the confirmation of a text source names it; a ticket or page names the source, and the count is said in the answer and the panel before Standardise.
      const described = source === 'text' ? `${this.confirm(p)}: ${plan.lines} ticket${plan.lines === 1 ? '' : 's'}, up to ${(plan.lines ?? 0) * 2} model calls (one per ticket and section)${p.research !== false && ctx.ports.research ? `, plus ${plan.lines} research run${plan.lines === 1 ? '' : 's'} (one per ticket, ${plan.lines} model request${plan.lines === 1 ? '' : 's'})` : ''}` : this.confirm(p);
      personsYes(ctx, described);
      const started = await b.start({ text, ...(project ? { project } : {}), ...(label ? { label } : {}) });
      if (!started.ok || !started.batchId) throw new PoRefuse('invalid', started.message);
      const batchId = started.batchId;
      const sp = b.standardisePlan(batchId);
      // S5 finish: the drafts are researched FIRST (one run per ticket, started and read-only), so Propose reads the findings as they arrive; the count is in the answer.
      const ids = ctx.ports.drafts.items(batchId).filter((d) => d.status !== 'created' && d.status !== 'dropped' && d.status !== 'merged').map((d) => d.id);
      const researched: string[] = [];
      if (p.research !== false && ctx.ports.research && ids.length > 0) {
        for (const id of ids) if ((await ctx.ports.research.start(id, { silent: true }).catch(() => ({ started: false }))).started) researched.push(id);
      }
      const done = await b.standardise(batchId);
      return {
        message: `${started.message} ${done.ok ? `${done.message}` : `The agents could not finish: ${done.message}`} (${sp.calls} model call${sp.calls === 1 ? '' : 's'} planned, ${done.calls} made.) ${researched.length ? `${researched.length} research run${researched.length === 1 ? '' : 's'} started, one per ticket (about ${researched.length} more model request${researched.length === 1 ? '' : 's'}); Propose reads what they find. ` : ''}The drafts are in Drafts; a complete one moves to PO check.`,
        data: { batchId, calls: done.calls, researched },
        echo: `You dispatched an agent to draft ${batchId} in the panel`,
        key: batchId,
        filled: 'Drafts',
      };
    },
  },
];
