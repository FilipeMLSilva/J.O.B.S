// S0: the PO actions, one entry each (see registry.ts). A handler is a short function over the ports; it never talks to Jira itself:
// every Jira write is `ports.writer.apply(op, consent)`, the one approval-gated writer path.
//
// What no entry here has, on purpose: a parameter for the ticket's INTENT. The intent is the person's own words, written through the
// separate `HumanIntentPort` (types.ts), which no action is built over (intent.test.ts).

import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { changeDecisionId, classifyDecisionId, describeDecision } from '../tracker/decisions.js';
import { answerBatchGap, answerText, BATCH_ACTIONS, BATCH_RE } from './batchActions.js';
import { BOARD_ACTIONS, lifecycleOp, markReadyWrites } from './boardActions.js';
import { PENDING_ACTIONS } from './pendingActions.js';
import { RESEARCH_ACTIONS } from './researchActions.js';
import { createRefusal } from '../../research/po/readiness.js';
import { backlogReadyGate, readinessOf, sectionText } from './readyGate.js';
import { CREATE_ACTIONS, ticketCreateText, ticketUpdateText } from './createActions.js';
import { batchLabelOf } from '../tracker/creations.js';
import { PoRefuse } from './refuse.js';
import { draftIsOpen, type BatchDraft, type ParamSpec, type PoActionDef, type PoActionPorts, type PoHandled, type PoHandlerContext, type PoParams, type PoWriteOp } from './types.js';

const KEY: ParamSpec = { type: 'string', required: true, description: 'The Jira ticket key, for example SHOP-41.', maxLength: 40 };
/** A key a navigation action may also take as a draft number ("Ticket #7", "Batch #3"): the draft is not in Jira yet. */
const KEY_OR_DRAFT: ParamSpec = { ...KEY, description: 'The Jira ticket key, for example SHOP-41, or the number of a draft that is not in Jira yet, for example Ticket #7.', draftOk: true };
const DEVS_REFINED: ParamSpec = { type: 'boolean', description: 'True only when the person says the developers refined the ticket: then the Refine by Devs tag is removed. Left out, the tag stays.' };
const TEXT = (what: string): ParamSpec => ({ type: 'string', required: true, description: what, maxLength: 4000 });
const str = (p: PoParams, name: string): string => String(p[name] ?? '');
const list = (p: PoParams, name: string): string[] => (Array.isArray(p[name]) ? (p[name] as string[]) : []);

async function write(ctx: PoHandlerContext, op: PoWriteOp): Promise<string> {
  const consent = ctx.call.consent;
  if (!consent) throw new PoRefuse('no-consent', 'The person has not said yes, so nothing was written.'); // the registry checked; this is the second lock
  const out = await ctx.ports.writer.apply(op, consent);
  if (out.kind === 'refused') throw new PoRefuse('failed', out.reason);
  if (out.kind === 'failed') throw new PoRefuse('failed', `Jira did not take it: ${out.message}`);
  return out.summary;
}

/** The question for an acknowledgement: what the person says yes to. With `reactInJira` it NAMES the Jira reaction (and that it is untested). */
function acknowledgeText(p: PoParams): string {
  return p.reactInJira === true
    ? `Add a thumbs ${str(p, 'reaction')} reaction to comment ${str(p, 'commentId') || '(none named)'} on ${str(p, 'key')} in Jira, and record it in J.O.B.S (Jira's reaction request has not been tested on a live Jira)`
    : `Record a thumbs ${str(p, 'reaction')} on ${str(p, 'key')} in J.O.B.S (nothing is sent to Jira)`;
}

const words = (items: readonly string[]): string => items.map((s) => `"${s}"`).join(', ');

/** Why a draft cannot be created now, or undefined when it can. */
function notReady(d: BatchDraft): string | undefined {
  if (d.status === 'created') return `${d.id} is already created${d.createdKey ? ` as ${d.createdKey}` : ''}`;
  if (d.status === 'dropped' || d.status === 'merged') return `${d.id} was ${d.status}`;
  if (d.status === 'gap') return d.gaps?.length ? `${d.id} is not complete yet: ${d.gaps[0]}` : `${d.id} still has a question to answer`;
  return undefined;
}

/**
 * Creates drafts ONE AT A TIME through the approval-gated writer, in order, with no automatic retry: a refused one is recorded with Jira's reason and
 * the next goes on. A created draft is never created again (`claim` + the status), so running it twice creates nothing twice.
 */
// the Definition of Ready (`readinessOf`), the "PO Research" sentence of a yes (`sectionText`) and the gate in front of backlog ready live in readyGate.ts: the Board's moves use them too.

/** What Mark as Ready does to this ticket, for the question. */
const readyWords = (ports: PoActionPorts, key: string): string => {
  const m = ports.readyMove?.(key);
  return m ? (m.already ? ' (it is in the Ready column already: its refinement labels come off)' : ` (it moves to ${m.to}; its refinement labels come off)`) : ' (no watched board has a Ready column for it: it gets the Backlog ready mark)';
};

/** An overruled blocker reaches the developers: the new ticket carries the Refine by Devs label (labels mode). */
function withDevsTag(ports: PoActionPorts, id: string, labels: readonly string[] | undefined): string[] {
  const have = [...(labels ?? [])];
  const lc = ports.lifecycle();
  if (lc.mode === 'labels' && ports.research?.hasOverruledBlocker?.(id) && !have.some((l) => l.toLowerCase() === lc.refineByDevs.toLowerCase())) have.push(lc.refineByDevs);
  return have;
}

/** The question Create asks when the draft names no team and none is known for its project ("Which team owns this ticket?"), or undefined. Best effort: lists that cannot be read ask nothing. */
export async function teamQuestion(ports: PoActionPorts, d: Pick<BatchDraft, 'id' | 'project' | 'team'>): Promise<string | undefined> {
  if (d.team !== undefined || !ports.tickets) return undefined;
  const lists = await ports.tickets.lists(d.project).catch(() => undefined);
  if (!lists?.team || lists.team.project) return undefined;
  const some = lists.team.known.slice(0, 8).map((t) => t.name);
  return `Which team owns ${d.id}? None found on ${d.project}'s recent tickets. Name it with jobs_poSetTeam${some.length ? ` (teams in use: ${some.join(', ')})` : ''}, or say "no team"`;
}

/** The team id the page showed for a draft that names none (the project's team from the same lists), so the create carries it and does not look again at click time. Undefined: none shown. */
export async function shownTeamId(ports: PoActionPorts, d: Pick<BatchDraft, 'project' | 'team'>): Promise<string | undefined> {
  if (d.team !== undefined || !ports.tickets) return undefined;
  const lists = await ports.tickets.lists(d.project).catch(() => undefined);
  return lists?.team?.project?.id;
}

async function createDrafts(ctx: PoHandlerContext, drafts: readonly BatchDraft[], without: readonly string[] = []): Promise<{ created: { id: string; key: string; leftOut?: string[]; chatNote?: string; updated?: boolean }[]; refused: { id: string; why: string }[]; skipped: string[] }> {
  const created: { id: string; key: string; leftOut?: string[]; chatNote?: string; updated?: boolean }[] = [];
  const refused: { id: string; why: string }[] = [];
  const skipped: string[] = [];
  const consent = ctx.call.consent;
  if (!consent) throw new PoRefuse('no-consent', 'The person has not said yes, so nothing was written.');
  for (const d of drafts) {
    const why = notReady(d);
    if (why) {
      skipped.push(why);
      continue;
    }
    // S5b (B1): Create may go on with open should-fix and notes, never with an open blocker from research.
    const check = await readinessOf(ctx.ports, d.id);
    const refusal = check.problem ?? (check.ready ? createRefusal(check.ready) : undefined);
    if (refusal) {
      skipped.push(refusal);
      continue;
    }
    // A new ticket gets its project's team; when none can be found, the person is asked first (or says "no team")
    const teamAsk = d.updates ? undefined : await teamQuestion(ctx.ports, d);
    if (teamAsk) {
      skipped.push(teamAsk);
      continue;
    }
    const shownTeam = d.updates ? undefined : await shownTeamId(ctx.ports, d);
    const researchPart = ctx.ports.research?.section?.(d.id);
    if (!ctx.ports.drafts.claim(d.id)) {
      skipped.push(`${d.id} is already being created`);
      continue;
    }
    const out = await ctx.ports.writer.apply(
      d.updates
        ? {
            // A draft opened from an existing ticket UPDATES it; the old path made a second, new ticket.
            kind: 'updateTicket',
            key: d.updates,
            draftId: d.id,
            summary: d.summary,
            description: researchPart ? `${d.description}

${researchPart}` : d.description,
            ...(d.criteria?.length ? { criteria: d.criteria } : {}),
            ...(d.updatesBase !== undefined ? { basedOn: d.updatesBase } : {}),
          }
        : {
        kind: 'createTicket',
        key: d.id,
        project: d.project,
        summary: d.summary,
        description: researchPart ? `${d.description}

${researchPart}` : d.description,
        ...(d.issueType ? { issueType: d.issueType } : {}),
        ...(d.batchId ? { batchId: d.batchId } : {}),
        ...(d.criteria?.length ? { criteria: d.criteria } : {}),
        ...(d.priority ? { priority: d.priority } : {}),
        ...(d.epic ? { epic: d.epic } : {}),
        ...(withDevsTag(ctx.ports, d.id, d.labels).length ? { labels: withDevsTag(ctx.ports, d.id, d.labels) } : {}),
        ...(d.components?.length ? { components: d.components } : {}),
        ...(d.team !== undefined ? { team: d.team } : shownTeam ? { team: shownTeam } : {}),
        ...(d.resumed ? { resumed: true } : {}),
        ...(without.length ? { without } : {}),
      },
      consent,
    );
    if (out.kind === 'written' && out.createdKey) {
      ctx.ports.drafts.markCreated(d.id, out.createdKey);
      // The draft's chat, if it has one, is named after the ticket now. Its failure never undoes the create: it is said in words.
      const chat = DRAFT_NUMBER_RE.test(d.id) ? await ctx.ports.view.renameChat?.(d.id, out.createdKey).catch((e: unknown) => ({ renamed: false, note: `The chat could not be renamed (${e instanceof Error ? e.message : String(e)}). The ticket is created.` })) : undefined;
      created.push({ id: d.id, key: out.createdKey, ...(d.updates ? { updated: true } : {}), ...(out.leftOut?.length ? { leftOut: out.leftOut } : {}), ...(chat?.note ? { chatNote: chat.note } : {}) });
    } else {
      const raw = out.kind === 'written' ? 'Jira did not say the new ticket key' : out.kind === 'refused' ? out.reason : out.message;
      const reason = raw.replace(/^HTTP \d{3} [A-Z]+ \S+:\s*/, ''); // Jira's own words, without the request line
      ctx.ports.drafts.markRefused(d.id, reason);
      refused.push({ id: d.id, why: reason });
    }
  }
  return { created, refused, skipped };
}

function createdText(r: { created: { id: string; key: string; leftOut?: string[]; chatNote?: string; updated?: boolean }[]; refused: { id: string; why: string }[]; skipped: string[] }, left: number): string {
  const upd = r.created.filter((c) => c.updated);
  if (upd.length === r.created.length && upd.length) return `${upd.length} updated (${upd.map((c) => `${c.id} finished ${c.key}`).join(', ')}), no new ticket made${r.refused.length ? `; ${r.refused.length} refused (${r.refused.map((x) => `${x.id}: ${x.why}`).join('; ')})` : ''}. ${left > 0 ? `${left} still open.` : 'Nothing is left open.'}`;
  const parts = [`${r.created.length} created${r.created.length ? ` (${r.created.map((c) => `${c.id} as ${c.key}${c.leftOut?.length ? `, without ${c.leftOut.join(' and ')} because Jira's create screen would not take it` : ''}`).join(', ')})` : ''}`];
  if (r.refused.length) parts.push(`${r.refused.length} refused (${r.refused.map((x) => `${x.id}: ${x.why}`).join('; ')})`);
  if (r.skipped.length) parts.push(`left alone: ${r.skipped.join('; ')}`);
  return `${parts.join(', ')}. ${left > 0 ? `${left} still open.` : 'Nothing is left open.'}`;
}

export const PO_ACTIONS: readonly PoActionDef[] = [
  {
    id: 'focus',
    title: 'Open an item',
    kind: 'nav',
    description: 'Open a ticket in the PO focus panel so the person sees its thread, description and decisions. Navigation only: nothing is written.',
    params: { key: KEY_OR_DRAFT },
    confirm: (p) => `Open ${str(p, 'key')} in the panel`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      await ports.view.focus(key);
      ports.events.emit({ type: 'focus', key, at: ports.now() });
      // What the chat may need to know, as plain text it reads here (nothing is pushed into Copilot): the open decisions with their options, and the
      // last things the person did in the panel.
      const asks = ports.state.openDecisions(key).map(describeDecision);
      const done = ports.state.activity(key).map((a) => a.text);
      const draft = ports.tickets?.summary(key) ?? ports.batches?.summary(key);
      const research = ports.research?.summary?.(key);
      const lines = [`${key} is open in the panel.`, ...(draft ? [draft] : []), ...(research ? [research] : []), ...asks, ...(done.length ? [`Done in the panel lately: ${done.join('; ')}.`] : [])];
      return { message: lines.join(' '), echo: `You opened ${key} in the panel`, key };
    },
  },
  {
    id: 'acknowledge',
    title: 'Acknowledge',
    kind: 'local',
    description:
      'Give a ticket\'s latest comment or question a thumbs up or down without writing a reply. It is ALWAYS recorded in the ticket\'s history in J.O.B.S and leaves Needs you, and it never posts a comment. Optionally (reactInJira, with the comment\'s numeric id) the same thumb is also tried as Jira\'s own comment reaction when the person agreed to exactly that: Jira Data Center has them since 8.18 as an internal, unsupported feature, and J.O.B.S has not been able to test adding one on a live Jira. If Jira does not take it, the record stays and the person is told.',
    params: {
      key: KEY,
      reaction: { type: 'string', required: true, description: 'up (agree, seen) or down (disagree).', oneOf: ['up', 'down'] },
      commentId: { type: 'string', description: 'The numeric id of the comment to react to in Jira (from the ticket\'s Activity). Only needed with reactInJira.', maxLength: 80 },
      reactInJira: { type: 'boolean', description: 'Also try the thumb as Jira\'s own reaction on that comment. Needs the person\'s yes for exactly that.' },
    },
    consentWhen: (p) => p.reactInJira === true,
    confirm: acknowledgeText,
    async handler(p, { ports, call }) {
      const key = str(p, 'key');
      const reaction = str(p, 'reaction') as 'up' | 'down';
      const consent = call.consent;
      ports.state.acknowledge(key, reaction); // ALWAYS first: whatever happens in Jira, the record stays and the item leaves Needs you
      const base = `${key}: thumbs ${reaction} recorded in J.O.B.S. No comment was posted.`;
      const echo = `You gave ${key} a thumbs ${reaction} in the panel`;
      let message = base;
      if (p.reactInJira === true) {
        const failed = (why: string): string => `Recorded in J.O.B.S; Jira did not take the reaction: ${why}`;
        const commentId = str(p, 'commentId');
        if (!/^\d{1,12}$/.test(commentId)) message = failed('no comment id was given (the numeric id of the comment to react to).');
        else if (consent?.text !== acknowledgeText(p)) message = failed('the person has not said yes to exactly that, so nothing was sent.');
        else if (await ports.gate.stopped()) message = failed('J.O.B.S is stopped (kill switch), so nothing was sent.');
        else if (!(await ports.reactions?.available(reaction))) message = failed('this Jira does not offer comment reactions (or they could not be read), so only J.O.B.S recorded it.');
        else {
          const out = await ports.writer.apply({ kind: 'reaction', key, commentId, reaction }, consent!);
          if (out.kind === 'written') message = `${key}: thumbs ${reaction} recorded in J.O.B.S and added in Jira as a reaction (the request is untested on a live Jira). No comment was posted.`;
          else message = failed(out.kind === 'refused' ? out.reason : out.message);
        }
      }
      return { message, echo, key, filled: 'Activity' };
    },
  },
  {
    id: 'leaveIt',
    title: 'Leave it',
    kind: 'local',
    description:
      'Leave a Needs you ticket as it is: it leaves Needs you and J.O.B.S stops reminding the person of what it waits on now (an unfinished ticket, a flag, a comment, a change...). Only something new brings it back: a new comment or question, a move back, a change by someone else. Nothing is written to Jira. With back: true it returns to Needs you.',
    params: {
      key: KEY,
      reasons: { type: 'string', description: 'The Needs you reasons being left, comma separated (incomplete, stale, flag, comment, changed...). Left out: every reason it has now.', maxLength: 300 },
      back: { type: 'boolean', description: 'True to undo an earlier Leave it: the ticket returns to Needs you at the next read.' },
    },
    confirm: (p) => (p.back === true ? `Bring ${str(p, 'key')} back to Needs you` : `Leave ${str(p, 'key')} as it is (no more reminders until something new happens)`),
    async handler(p, { ports }) {
      const key = str(p, 'key');
      if (p.back === true) {
        const had = ports.state.unleave(key);
        return { message: had ? `${key} is back: it returns to Needs you at the next read if it still needs you.` : `${key} was not left, so nothing changed.`, echo: `You brought ${key} back to Needs you`, key };
      }
      const kinds = str(p, 'reasons').split(',').map((k) => k.trim()).filter(Boolean);
      ports.state.leave(key, kinds.length ? kinds : ['*']);
      return { message: `${key} is left as it is: it leaves Needs you, and only something new (a comment, a question, a move back, a change) brings it back. Nothing was written to Jira.`, echo: `You left ${key} as it is`, key, filled: 'Activity' };
    },
  },
  {
    id: 'quickReply',
    title: 'Quick reply',
    kind: 'write',
    description:
      'Comment on a ticket as the product owner, with the words the person settled on. Optionally also record it as a decision. Writes to Jira: the person is asked first. Never use this to state what the ticket is for (the intent): that is only ever the person\'s own words.',
    params: {
      key: KEY,
      text: TEXT('The comment, in the person\'s own words.'),
      recordAsDecision: { type: 'boolean', description: 'Also record this reply as a decision on the ticket.' },
    },
    confirm: (p) => `Post this comment on ${str(p, 'key')}${p.recordAsDecision === true ? ' and record it as a decision' : ''}: "${preview(str(p, 'text'))}"`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      await write(ctx, { kind: 'comment', key, text: str(p, 'text') });
      if (p.recordAsDecision === true) ctx.ports.state.addDecision(key, str(p, 'text'), 'reply');
      return { message: `Commented on ${key}${p.recordAsDecision === true ? ' and recorded it as a decision' : ''}.`, echo: `You replied on ${key} in the panel${p.recordAsDecision === true ? ' and recorded it as a decision' : ''}`, key, filled: 'Activity' };
    },
  },
  {
    id: 'recordDecision',
    title: 'Record a decision',
    kind: 'write',
    description: 'Record a decision on a ticket: it is added to the ticket\'s Decisions and written to Jira as a comment so the team can see it. Writes to Jira: the person is asked first.',
    params: { key: KEY, text: TEXT('The decision, in plain words: what was decided and why.') },
    confirm: (p) => `Record this decision on ${str(p, 'key')} and post it as a comment: "${preview(str(p, 'text'))}"`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      const id = `D${ctx.ports.state.decisions(key).length + 1}`;
      await write(ctx, { kind: 'comment', key, text: `Decision ${id}: ${str(p, 'text')}` });
      const d = ctx.ports.state.addDecision(key, str(p, 'text'), 'decision');
      return { message: `Recorded decision ${d.id} on ${key}.`, data: { decisionId: d.id }, echo: `You recorded decision ${d.id} on ${key} in the panel`, key, filled: 'Decisions' };
    },
  },
  {
    id: 'answerGap',
    title: 'Answer a gap',
    kind: 'local',
    description: 'Answer one open question of a draft ticket that is not created yet: yes, no, ask J.O.B.S to research it, or a typed answer. Writes nothing to Jira.',
    params: {
      draftId: { type: 'string', required: true, description: 'The draft number, for example Ticket #7.', maxLength: 40 },
      gapId: { type: 'string', required: true, description: 'Which question of the draft is being answered.', maxLength: 80 },
      answer: { type: 'string', required: true, description: 'yes, no, research (look it up), or typed (then give the text).', oneOf: ['yes', 'no', 'research', 'typed'] },
      text: { type: 'string', description: 'The typed answer, when answer is typed.', maxLength: 2000 },
      items: { type: 'string[]', description: 'For a question that applies to several items of a batch: the items the answer covers (the ticked checkboxes).' },
    },
    consentWhen: (p) => BATCH_RE.test(str(p, 'draftId')) && str(p, 'answer') === 'typed',
    confirm: (p) => (BATCH_RE.test(str(p, 'draftId')) ? answerText(p) : `Answer ${str(p, 'gapId')} of ${str(p, 'draftId')} with "${str(p, 'answer')}"`),
    async handler(p, ctx) {
      const { ports } = ctx;
      if (BATCH_RE.test(str(p, 'draftId')) && ports.batches) return answerBatchGap(p, ctx);
      const kind = str(p, 'answer') as 'yes' | 'no' | 'research' | 'typed';
      if (kind === 'typed' && !str(p, 'text')) throw new PoRefuse('invalid', 'A typed answer needs its text.');
      const draftId = str(p, 'draftId');
      const gapId = str(p, 'gapId');
      const grouped = ports.state.openDecisions(draftId).find((d) => d.id === `po-grouped-gap:${draftId}:${gapId}`);
      const items = list(p, 'items');
      if (grouped?.appliesTo) {
        const stray = items.filter((i) => !grouped.appliesTo!.includes(i));
        if (stray.length) throw new PoRefuse('invalid', `${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} not among the items this question applies to.`);
        if (items.length === 0) throw new PoRefuse('invalid', 'Say which of the items the answer covers (tick at least one).');
      } else if (items.length) {
        throw new PoRefuse('invalid', 'This question does not apply to a list of items.');
      }
      ports.state.answerGap(draftId, gapId, kind, kind === 'typed' ? str(p, 'text') : undefined, grouped ? items : undefined);
      ports.state.resolveDecision(`po-gap:${draftId}:${gapId}`);
      ports.state.resolveDecision(`po-grouped-gap:${draftId}:${gapId}`);
      const said = kind === 'research' ? 'to look it up' : kind;
      return { message: `Answered ${str(p, 'gapId')} of ${draftId}: ${said}.`, echo: `You answered a question of ${draftId} in the panel (${said})`, key: draftId, filled: 'Gaps' };
    },
  },
  {
    id: 'keepChange',
    title: 'Approve a change',
    kind: 'local',
    description: 'Approve a change someone else made to a ticket: it is marked seen and leaves Needs you. Writes nothing to Jira.',
    params: { key: KEY, changeId: { type: 'string', required: true, description: 'Which change (from the ticket\'s Activity).', maxLength: 80 } },
    confirm: (p) => `Approve the change on ${str(p, 'key')}`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const change = await ports.changes.get(key, str(p, 'changeId'));
      if (!change) throw new PoRefuse('nothing-found', `There is no change ${str(p, 'changeId')} on ${key} to keep.`);
      ports.state.keepChange(key, change.id);
      ports.state.resolveDecision(changeDecisionId(key, change.id));
      return { message: `Kept ${change.by}'s change to the ${change.field} of ${key}.`, echo: `You kept ${change.by}'s change in the panel`, key, filled: 'Description' };
    },
  },
  {
    id: 'revertChange',
    title: 'Disapprove a change',
    kind: 'write',
    description: 'Disapprove a change: write the earlier text of a ticket back, undoing a change someone else made to its description. Writes to Jira: the person is asked first.',
    params: { key: KEY, changeId: { type: 'string', required: true, description: 'Which change (from the ticket\'s Activity).', maxLength: 80 } },
    confirm: (p) => `Write the earlier text back on ${str(p, 'key')}, undoing change ${str(p, 'changeId')}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      const change = await ctx.ports.changes.get(key, str(p, 'changeId'));
      if (!change) throw new PoRefuse('nothing-found', `There is no change ${str(p, 'changeId')} on ${key} to revert.`);
      if (change.field !== 'description') throw new PoRefuse('invalid', `A change to the ${change.field} cannot be reverted from here; only the description.`);
      await write(ctx, { kind: 'restore', key, field: change.field, text: change.before });
      ctx.ports.state.keepChange(key, change.id);
      ctx.ports.state.resolveDecision(changeDecisionId(key, change.id));
      return { message: `Put the earlier ${change.field} of ${key} back (undoing ${change.by}'s change).`, echo: `You reverted ${change.by}'s change in the panel`, key, filled: 'Description' };
    },
  },
  {
    id: 'setPriority',
    title: 'Set the priority',
    kind: 'write',
    description: 'Set a ticket\'s priority to one of the priorities this Jira offers (Highest, High, Medium...). Writes to Jira: the person is asked first.',
    params: { key: KEY, priority: { type: 'string', required: true, description: 'The priority\'s name as Jira shows it, for example High.', maxLength: 60 } },
    confirm: (p) => `Set the priority of ${str(p, 'key')} to ${str(p, 'priority')}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      const priority = str(p, 'priority').trim();
      if (!priority) throw new PoRefuse('invalid', 'Which priority? None was given, so nothing was written.');
      await write(ctx, { kind: 'priority', key, priority });
      return { message: `${key} is now ${priority}.`, echo: `You set ${key} to ${priority} in the panel`, key, filled: 'Review' };
    },
  },
  {
    id: 'setFlag',
    title: 'Flag or unflag',
    kind: 'write',
    description: 'Flag a ticket in Jira (the Flagged field: an impediment, something stands in its way), or take the flag off with on: false. Writes to Jira: the person is asked first.',
    params: { key: KEY, on: { type: 'boolean', required: true, description: 'True to flag it, false to take the flag off.' } },
    confirm: (p) => (p.on === true ? `Flag ${str(p, 'key')} as an impediment` : `Take the flag off ${str(p, 'key')}`),
    async handler(p, ctx) {
      const key = str(p, 'key');
      const on = p.on === true;
      await write(ctx, { kind: 'flag', key, on });
      return { message: on ? `${key} is flagged.` : `${key} is no longer flagged.`, echo: on ? `You flagged ${key} in the panel` : `You took the flag off ${key} in the panel`, key };
    },
  },
  {
    id: 'setEpic',
    title: 'Set the epic',
    kind: 'write',
    description: 'Put a ticket under an existing epic, or take it out of its epic when no epic is given. Writes to Jira: the person is asked first.',
    params: { key: KEY, epic: { type: 'string', description: 'The epic\'s ticket key, for example SHOP-3. Leave out to clear the epic.', maxLength: 40 } },
    confirm: (p) => (p.epic ? `Put ${str(p, 'key')} under the epic ${str(p, 'epic')}` : `Take ${str(p, 'key')} out of its epic`),
    async handler(p, ctx) {
      const key = str(p, 'key');
      const epic = p.epic ? str(p, 'epic').toUpperCase() : null;
      if (epic !== null && !/^[A-Z][A-Z0-9_]*-\d{1,9}$/.test(epic)) throw new PoRefuse('invalid', `"${epic}" is not an epic key like SHOP-3.`);
      await write(ctx, { kind: 'epic', key, epic });
      ctx.ports.state.resolveDecision(classifyDecisionId(key, 'epic'));
      return { message: epic ? `${key} is now under ${epic}.` : `${key} is out of its epic.`, echo: epic ? `You put ${key} under ${epic} in the panel` : `You took ${key} out of its epic in the panel`, key, filled: 'Review' };
    },
  },
  {
    id: 'setLabels',
    title: 'Set labels',
    kind: 'write',
    description: 'Add and/or remove labels on a ticket (new labels are fine). Writes to Jira: the person is asked first.',
    params: { key: KEY, add: { type: 'string[]', description: 'Labels to add.' }, remove: { type: 'string[]', description: 'Labels to remove.' } },
    confirm: (p) => `On ${str(p, 'key')}: ${changeText('labels', list(p, 'add'), list(p, 'remove'))}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      const add = list(p, 'add');
      const remove = list(p, 'remove');
      if (add.length + remove.length === 0) throw new PoRefuse('invalid', 'Say which labels to add or remove.');
      await write(ctx, { kind: 'labels', key, add, remove });
      ctx.ports.state.resolveDecision(classifyDecisionId(key, 'labels'));
      return { message: `${key}: ${changeText('labels', add, remove)}.`, echo: `You changed the labels of ${key} in the panel`, key, filled: 'Review' };
    },
  },
  {
    id: 'setComponents',
    title: 'Set components',
    kind: 'write',
    description: 'Add and/or remove components on a ticket. Writes to Jira: the person is asked first.',
    params: { key: KEY, add: { type: 'string[]', description: 'Components to add.' }, remove: { type: 'string[]', description: 'Components to remove.' } },
    confirm: (p) => `On ${str(p, 'key')}: ${changeText('components', list(p, 'add'), list(p, 'remove'))}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      const add = list(p, 'add');
      const remove = list(p, 'remove');
      if (add.length + remove.length === 0) throw new PoRefuse('invalid', 'Say which components to add or remove.');
      await write(ctx, { kind: 'components', key, add, remove });
      ctx.ports.state.resolveDecision(classifyDecisionId(key, 'components'));
      return { message: `${key}: ${changeText('components', add, remove)}.`, echo: `You changed the components of ${key} in the panel`, key, filled: 'Review' };
    },
  },
  {
    id: 'tagRefineByDevs',
    title: 'Tag Refine by Devs',
    kind: 'write',
    description: 'Flag a ticket for the developers to refine: Dev mode then lists it as needing refinement. Writes to Jira (a label or a status, per the PO settings): the person is asked first.',
    params: { key: KEY },
    confirm: (p) => `Flag ${str(p, 'key')} for the developers to refine`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      await write(ctx, lifecycleOp(ctx.ports, key, 'tag'));
      return { message: `${key} is flagged for the developers to refine.`, echo: `You flagged ${key} for the developers to refine in the panel`, key, filled: 'Lifecycle' };
    },
  },
  {
    id: 'markRefined',
    title: 'Mark refined',
    kind: 'write',
    description: "The ticket is refined (the Refined stage; the PO check label too, when one is set). The Refine by Devs tag is removed ONLY when devsRefined is true, which the person says: never silently. Writes to Jira: the person is asked first.",
    params: { key: KEY, devsRefined: DEVS_REFINED },
    confirm: (p) => `Mark ${str(p, 'key')} as refined${p.devsRefined === true ? '; the developers refined it, so the Refine by Devs tag is removed' : ''}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      await write(ctx, lifecycleOp(ctx.ports, key, 'refined', p.devsRefined === true));
      return { message: `${key} is refined: Mark as Ready when you have read it.`, echo: `You marked ${key} as refined in the panel`, key, filled: 'Lifecycle' };
    },
  },
  {
    id: 'markBacklogReady',
    title: 'Mark as Ready',
    kind: 'write',
    description:
      "Mark as Ready: the ticket is ready for development. It moves to the board's Ready (Prioritized) column (a status transition) when it is not there yet, and the Refine by Devs label (and a PO check label, when one is set) comes off. A board with no Ready column gets the Backlog ready label instead. Writes to Jira: the person is asked first.",
    params: { key: KEY, devsRefined: DEVS_REFINED },
    confirm: (p) => `Mark ${str(p, 'key')} as Ready for development`,
    describe: (p, ports) => `Mark ${str(p, 'key')} as Ready for development${readyWords(ports, str(p, 'key'))}${ports.research?.section?.(str(p, 'key')) ? `.${sectionText(ports, str(p, 'key'))}` : ''}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      // The developers read the research on the ticket: the section first (one write, the yes already given names it), then the move. A section that could not be written stops here.
      const section = await backlogReadyGate(ctx.ports, key);
      if (section) await write(ctx, { kind: 'researchSection', key, section });
      // The board's Ready column; the label only where there is none
      const where = await markReadyWrites(ctx, key);
      return { message: `${key} is Ready for development. ${where}`, echo: `You marked ${key} as Ready in the panel`, key, filled: 'Lifecycle' };
    },
  },
  {
    id: 'writeResearch',
    title: 'Write the research to the ticket',
    kind: 'write',
    description:
      "Write what research found on a ticket that is already in Jira into its description, as the PO Research section (replacing an earlier one; every other line stays as it is): the findings that stand, the overrules with their reasons, research's verdict on each edge case (settled by research, or for a developer) and the edge cases and criteria it proposes. A draft takes these into its own fields by itself; this is for Jira tickets only. Writes to Jira: the person is asked first.",
    params: { key: { ...KEY, description: 'The Jira key of the ticket whose research is written into its description.' } },
    confirm: (p) => `Write the research into the description of ${str(p, 'key')}, as its PO Research section`,
    describe: (p, ports) => `Write the research into the description of ${str(p, 'key')}.${sectionText(ports, str(p, 'key'))}`,
    async handler(p, ctx) {
      const key = str(p, 'key');
      if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new PoRefuse('invalid', `${key} is not in Jira yet: a draft takes the research into its own fields by itself. Nothing was written.`);
      const section = ctx.ports.research?.section?.(key);
      if (!section) throw new PoRefuse('nothing-found', `${key} has no research to write. Run research first. Nothing was written.`);
      await write(ctx, { kind: 'researchSection', key, section });
      return { message: `The research is in the description of ${key}, as its PO Research section.`, echo: `You wrote the research into ${key}`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'createBatch',
    title: 'Create the batch',
    kind: 'write',
    description:
      'Create the tickets of a batch in the backlog, one at a time, each marked with the batch number: all the ready ones, or only the items named. A ticket that is already created is never created again, so running it twice creates nothing twice; a refused one is reported and not retried by itself. The batch stays open until every item is created, dropped or merged. Writes to Jira: the person is asked first.',
    params: {
      batchId: { type: 'string', required: true, description: 'The batch number, for example Batch #3.', maxLength: 40 },
      itemIds: { type: 'string[]', description: 'Only these items of the batch. Leave out to create every ready item.' },
    },
    confirm: (p) => `Create ${Array.isArray(p.itemIds) && p.itemIds.length ? `the ${p.itemIds.length} selected ticket${p.itemIds.length === 1 ? '' : 's'}` : 'every ready ticket'} of ${str(p, 'batchId')} in the backlog, one at a time`,
    describe: (p, ports) => batchCreateText(str(p, 'batchId'), ports, list(p, 'itemIds')) ?? `Create the ready tickets of ${str(p, 'batchId')} in the backlog, one at a time`,
    async handler(p, ctx) {
      const batchId = str(p, 'batchId');
      const all = ctx.ports.drafts.items(batchId);
      if (all.length === 0) throw new PoRefuse('nothing-found', `There is no batch ${batchId}.`);
      const ids = list(p, 'itemIds');
      const stray = ids.filter((id) => !all.some((d) => d.id === id));
      if (stray.length) throw new PoRefuse('invalid', `${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} not in ${batchId}.`);
      const chosen = ids.length ? ids.map((id) => all.find((d) => d.id === id)!) : all.filter((d) => d.status === 'ready');
      if (chosen.length === 0) throw new PoRefuse('nothing-found', `${batchId} has no ready ticket to create.`);
      const r = await createDrafts(ctx, chosen);
      const left = ctx.ports.drafts.items(batchId).filter(draftIsOpen).length;
      return { message: `${batchId}: ${createdText(r, left)}`, data: { created: r.created, refused: r.refused, open: left }, echo: `You created ${r.created.length} ticket${r.created.length === 1 ? '' : 's'} of ${batchId} in the panel`, key: batchId, filled: 'Create' };
    },
  },
  {
    id: 'createDraft',
    title: 'Create this one',
    kind: 'write',
    description: 'Create ONE draft ticket (a single "Ticket #n" draft, or one ticket of a batch) in the backlog. A draft that is already created is never created twice: asking again answers the existing ticket and writes nothing. Writes to Jira: the person is asked first.',
    params: {
      draftId: { type: 'string', required: true, description: 'The draft, for example Ticket #7, or a ticket of Batch #3.', maxLength: 80 },
      without: { type: 'string', description: 'A field Jira refused on an earlier try (named in its refusal): create the ticket without it, with its text in the description. Only when the person says so.', maxLength: 40 },
    },
    confirm: (p) => `Create the ticket ${str(p, 'draftId')} in the backlog${p.without ? `, without the ${str(p, 'without')} field (its text goes in the description)` : ''}`,
    describe: (p, ports) => {
      const d = ports.drafts.draft(str(p, 'draftId'));
      const base = `${d?.ticket && d.updates ? ticketUpdateText({ ...d, updates: d.updates }) : d?.ticket ? ticketCreateText(d) : `Create the ticket ${str(p, 'draftId')} in the backlog`}${sectionText(ports, str(p, 'draftId'))}`;
      return p.without ? `${base} Leave out the ${str(p, 'without')} field Jira refused: its text goes in the description.` : base;
    },
    async handler(p, ctx) {
      const id = str(p, 'draftId');
      const d = ctx.ports.drafts.draft(id);
      if (!d) throw new PoRefuse('nothing-found', `There is no draft ${id}.`);
      if (d.status === 'created' && d.createdKey) {
        // Idempotent: a second Create (a double click, a chat retry, a reload) is answered with the ticket that exists, and nothing is written.
        return { message: `${id} is already in Jira as ${d.createdKey}. Nothing was written.`, data: { created: [], existing: d.createdKey, refused: [], open: 0, key: d.createdKey }, echo: `You asked to create ${id} again; it already is ${d.createdKey}`, key: d.createdKey, filled: 'Create' };
      }
      const r = await createDrafts(ctx, [d], typeof p.without === 'string' && p.without.trim() ? [p.without.trim()] : []);
      const left = d.batchId ? ctx.ports.drafts.items(d.batchId).filter(draftIsOpen).length : 0;
      if (r.created.length === 0 && r.refused.length === 0) throw new PoRefuse('invalid', `${r.skipped[0] ?? 'Nothing was created'}.`);
      const key = r.created[0]?.key;
      if (!d.batchId && !key && r.refused.length) throw new PoRefuse('failed', `${id} was not created: ${r.refused[0]!.why} It is still a draft, and nothing is in Jira.`);
      return { message: `${id}: ${createdText(r, left)}${r.created[0]?.chatNote ? ` ${r.created[0].chatNote}` : ''}`, data: { created: r.created, refused: r.refused, open: left, ...(key ? { key } : {}) }, echo: `You created ${id}${key ? ` as ${key}` : ''} in the panel`, key: d.batchId ?? key ?? id, filled: 'Create' };
    },
  },
  {
    id: 'openInJira',
    title: 'Open in Jira',
    kind: 'nav',
    description: 'Open the ticket in Jira in the browser. Navigation only: nothing is written.',
    params: { key: KEY },
    confirm: (p) => `Open ${str(p, 'key')} in Jira`,
    async handler(p, { ports }): Promise<PoHandled> {
      const key = str(p, 'key');
      const url = await ports.view.openInJira(key);
      return { message: `${key} is open in Jira.`, data: { url }, echo: `You opened ${key} in Jira`, key };
    },
  },
  {
    id: 'openInChat',
    title: 'Open in chat',
    kind: 'nav',
    description: 'Open (or go back to) the ticket\'s own chat, "PO - <KEY>" (a draft: "Creating - Ticket #7"). Navigation only: nothing is written.',
    params: { key: KEY_OR_DRAFT },
    confirm: (p) => `Open the chat for ${str(p, 'key')}`,
    async handler(p, { ports }): Promise<PoHandled> {
      const key = str(p, 'key');
      const title = await ports.view.openInChat(key);
      return { message: `The chat "${title}" is open.`, data: { title }, echo: `You opened the chat for ${key}`, key };
    },
  },
  ...CREATE_ACTIONS,
  ...BATCH_ACTIONS,
  ...BOARD_ACTIONS,
  ...RESEARCH_ACTIONS,
  ...PENDING_ACTIONS,
];

/** What the person says yes to when they create a batch's tickets: the count and the tickets, so a yes is for exactly these. */
function batchCreateText(batchId: string, ports: PoActionPorts, ids: readonly string[]): string | undefined {
  const all = ports.drafts.items(batchId);
  const chosen = ids.length ? ids.map((id) => all.find((d) => d.id === id)).filter((d): d is BatchDraft => !!d) : all.filter((d) => d.status === 'ready');
  if (chosen.length === 0) return undefined;
  const shown = chosen.slice(0, 30).map((d) => `${d.id} "${d.summary}"`).join(', ');
  return `Create ${chosen.length} ticket${chosen.length === 1 ? '' : 's'} of ${batchId} in the ${chosen[0]!.project} backlog, one at a time, each labelled ${batchLabelOf(batchId)}: ${shown}${chosen.some((d) => ports.research?.section?.(d.id)) ? '. Each ticket that was researched also gets a "PO Research" section in its description, for the developers' : ''}`;
}

function preview(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 160 ? `${t.slice(0, 157)}...` : t;
}

function changeText(what: string, add: readonly string[], remove: readonly string[]): string {
  const parts: string[] = [];
  if (add.length) parts.push(`add the ${what} ${words(add)}`);
  if (remove.length) parts.push(`remove the ${what} ${words(remove)}`);
  return parts.join(' and ') || `change the ${what}`;
}
