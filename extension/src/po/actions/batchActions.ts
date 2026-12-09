// The Batch actions, one registry entry each (command + chat tool + panel act, like every PO action). A handler is a short function over the ports. Nothing here
// writes to Jira: creating the tickets is `createBatch` / `createDraft` (actions.ts), through the ONE writer, after the person's yes for text that names the count and
// the tickets. What the person's yes covers here is local: the lines they pasted, the type, the words they answer a question with, dropping a line, Standardise (the
// model calls, counted before it starts) and Discard. From the panel a click IS the person; from a chat tool or a command the call counts only with the person's yes for
// exactly the text shown (`personsYes`), so a model cannot start a batch, answer for the person or drop their lines on its own.

import { rawLines } from '../batch/split.js';
import { personsYes } from './createActions.js';
import { PoRefuse } from './refuse.js';
import type { PoActionDef, PoActionPorts, PoBatchPort, PoHandlerContext, PoParams } from './types.js';

const str = (p: PoParams, name: string): string => String(p[name] ?? '');
const list = (p: PoParams, name: string): string[] => (Array.isArray(p[name]) ? (p[name] as string[]) : []);
export const BATCH_RE = /^Batch #\d+$/;
const BATCH: { type: 'string'; required: true; description: string; maxLength: number } = { type: 'string', required: true, description: 'The batch number, for example Batch #3.', maxLength: 40 };
const shown = (t: string, n = 400): string => (t.length > n ? `${t.slice(0, n - 3)}...` : t);

const needBatches = (ports: PoActionPorts): PoBatchPort => {
  if (!ports.batches) throw new PoRefuse('failed', 'Batches are not available in this window yet, so nothing was done.');
  return ports.batches;
};

/** The lines of a pasted list, as the confirmation shows them (the person sees what becomes a ticket). */
export const linesText = (text: string): string => {
  const lines = rawLines(text);
  return `${lines.length} line${lines.length === 1 ? '' : 's'}: ${shown(lines.map((l, n) => `${n + 1}. ${l}`).join(' '), 1200)}`;
};

const startText = (p: PoParams): string => `Start a batch of tickets in ${str(p, 'project') || 'the first project'} from these ${linesText(str(p, 'text'))} Nothing goes to Jira: they stay drafts on this machine.`;
const typeText = (p: PoParams): string => `Set the type of ${list(p, 'ids').length ? list(p, 'ids').join(', ') : `every ticket of ${str(p, 'batchId')}`} to ${str(p, 'type')}`;
const dropText = (p: PoParams): string => (p.dropped === false ? `Take ${str(p, 'draftId')} back into its batch` : `Drop ${str(p, 'draftId')}: it will not be created`);
const answerText = (p: PoParams): string => `Answer the question "${str(p, 'gapId')}" of ${str(p, 'draftId')} with "${shown(str(p, 'text'), 600)}" for ${list(p, 'items').length ? list(p, 'items').join(', ') : 'the tickets it applies to'}`;

export const BATCH_ACTIONS: readonly PoActionDef[] = [
  {
    id: 'newBatch',
    title: 'New batch',
    kind: 'local',
    description:
      "Start a batch of tickets from a list the person pasted (one ticket per line, at most 25): each line becomes a local draft 'Ticket #n' of 'Batch #n', repeats are merged into the first line, nothing goes to Jira. Pass the person's own lines exactly as pasted. The person is asked first, and the confirmation shows the lines.",
    params: {
      text: { type: 'string', required: true, description: "The person's pasted list, one item per line, exactly as they wrote it.", maxLength: 10500 },
      project: { type: 'string', description: 'The Jira project key, for example SHOP. Leave out for the first configured project.', maxLength: 20 },
      label: { type: 'string', description: 'What the list is, in the person\'s words (for example "QA report, sprint 14").', maxLength: 80 },
      from: { type: 'string', description: 'Who the list came from, when the person said (for example "K. Johnson"). Leave out when not said.', maxLength: 60 },
    },
    consentWhen: () => true,
    confirm: startText,
    async handler(p, ctx) {
      const b = needBatches(ctx.ports);
      const project = str(p, 'project').toUpperCase() || undefined;
      if (project && !b.projects().includes(project)) throw new PoRefuse('invalid', `${project} is not one of the configured projects (${b.projects().join(', ') || 'none yet: set jobs.po.projects'}).`);
      const plan = b.plan(str(p, 'text'));
      if (!plan.ok) throw new PoRefuse('invalid', plan.message);
      personsYes(ctx, this.confirm(p));
      const r = await b.start({ text: str(p, 'text'), ...(project ? { project } : {}), ...(str(p, 'label') ? { label: str(p, 'label') } : {}), ...(str(p, 'from') ? { from: str(p, 'from') } : {}) });
      if (!r.ok || !r.batchId) throw new PoRefuse('invalid', r.message);
      return { message: r.message, data: { batchId: r.batchId }, echo: `You started ${r.batchId} in the panel`, key: r.batchId, filled: 'Split' };
    },
  },
  {
    id: 'setBatchType',
    title: 'Set the type of a batch',
    kind: 'local',
    description: 'Set the ticket type (Story, Defect or Task) for every ticket of a batch, asked once, or only for the tickets named. The person chooses it: ask them once, for all. Writes nothing to Jira.',
    params: { batchId: BATCH, type: { type: 'string', required: true, description: 'Story, Defect or Task.', oneOf: ['Story', 'Defect', 'Task'] }, ids: { type: 'string[]', description: 'Only these tickets (for example Ticket #14). Leave out for every ticket of the batch.' } },
    consentWhen: () => true,
    confirm: typeText,
    async handler(p, ctx) {
      const b = needBatches(ctx.ports);
      personsYes(ctx, this.confirm(p));
      const r = b.setType(str(p, 'batchId'), str(p, 'type'), list(p, 'ids'));
      if (!r.ok) throw new PoRefuse('invalid', r.message);
      return { message: r.message, echo: `You set the type of ${str(p, 'batchId')} to ${str(p, 'type')} in the panel`, key: str(p, 'batchId'), filled: 'Standardise' };
    },
  },
  {
    id: 'batchShared',
    title: 'Set what all tickets of a batch share',
    kind: 'local',
    description: 'Set the Epic, the Labels or the Components once for every ticket of a batch (the same lists as Create). A ticket can override it. The batch label (batch-<n>) is added to every ticket by itself. Writes nothing to Jira.',
    params: {
      batchId: BATCH,
      field: { type: 'string', required: true, description: 'epic, labels or components.', oneOf: ['epic', 'labels', 'components'] },
      values: { type: 'string[]', description: 'For epic: the epic key (one), or nothing for none. For labels and components: the names.' },
      epicSummary: { type: 'string', description: 'The epic\'s title, for display.', maxLength: 200 },
    },
    confirm: (p) => `Set the ${str(p, 'field')} of every ticket of ${str(p, 'batchId')}`,
    async handler(p, { ports }) {
      const b = needBatches(ports);
      const field = str(p, 'field') as 'epic' | 'labels' | 'components';
      const r = b.setShared(str(p, 'batchId'), field, list(p, 'values'), str(p, 'epicSummary') || undefined);
      if (!r.ok) throw new PoRefuse('invalid', r.message);
      return { message: r.message, echo: `You set the ${field} of ${str(p, 'batchId')} in the panel`, key: str(p, 'batchId'), filled: 'Shared' };
    },
  },
  {
    id: 'dropTicket',
    title: 'Drop a ticket of a batch',
    kind: 'local',
    description: 'Drop a line of a batch (it is not created), or take it back. The person decides which lines go. Writes nothing to Jira.',
    params: { draftId: { type: 'string', required: true, description: 'The ticket, for example Ticket #14.', maxLength: 40 }, dropped: { type: 'boolean', description: 'false takes a dropped line back. Default: drop it.' } },
    consentWhen: () => true,
    confirm: dropText,
    async handler(p, ctx) {
      const b = needBatches(ctx.ports);
      personsYes(ctx, this.confirm(p));
      const r = b.drop(str(p, 'draftId'), p.dropped !== false);
      if (!r.ok) throw new PoRefuse('invalid', r.message);
      return { message: r.message, echo: `${p.dropped === false ? 'You took back' : 'You dropped'} ${str(p, 'draftId')} in the panel`, key: str(p, 'draftId'), filled: 'Split' };
    },
  },
  {
    id: 'standardiseBatch',
    title: 'Standardise a batch',
    kind: 'local',
    description:
      "Ask the model to propose, for each ticket of a batch, a short title and (for a Story whose Why the person confirmed) acceptance criteria: ONE model call per ticket and section, each seeing only that ticket's own text. It never writes What or Why. The confirmation says how many model calls it will make. Writes nothing to Jira.",
    params: { batchId: BATCH },
    consentWhen: () => true,
    confirm: (p) => `Standardise ${str(p, 'batchId')}: one model call per ticket and section`,
    describe: (p, ports) => (ports.batches ? `Standardise ${str(p, 'batchId')}. ${ports.batches.standardisePlan(str(p, 'batchId')).message}` : `Standardise ${str(p, 'batchId')}`),
    async handler(p, ctx) {
      const b = needBatches(ctx.ports);
      const id = str(p, 'batchId');
      personsYes(ctx, `Standardise ${id}. ${b.standardisePlan(id).message}`);
      const r = await b.standardise(id);
      if (!r.ok && r.calls === 0) throw new PoRefuse('failed', r.message);
      return { message: r.message, data: { calls: r.calls }, echo: `You standardised ${id} in the panel (${r.calls} model calls)`, key: id, filled: 'Standardise' };
    },
  },
  {
    id: 'discardBatch',
    title: 'Discard a batch',
    kind: 'local',
    description: 'Discard a batch: its local drafts are deleted. Nothing in Jira is touched, and a ticket that was already created stays. The person is asked first.',
    params: { batchId: BATCH },
    consentWhen: () => true,
    confirm: (p) => `Discard ${str(p, 'batchId')}: delete its local drafts. Nothing in Jira is touched`,
    describe: (p, ports) => {
      const i = ports.batches?.info(str(p, 'batchId'));
      const n = i ? i.lines - i.created : undefined;
      return `Discard ${str(p, 'batchId')}: delete ${n === undefined ? 'its' : `its ${n}`} local draft${n === 1 ? '' : 's'}. Nothing in Jira is touched${i?.created ? `, and the ${i.created} ticket${i.created === 1 ? '' : 's'} already created stay` : ''}`;
    },
    async handler(p, ctx) {
      const b = needBatches(ctx.ports);
      const id = str(p, 'batchId');
      const asked = ctx.ports.batches ? (this.describe?.(p, ctx.ports) ?? this.confirm(p)) : this.confirm(p);
      personsYes(ctx, asked);
      const r = b.discard(id);
      if (!r.ok) throw new PoRefuse('nothing-found', r.message);
      return { message: r.message, echo: `You discarded ${id} in the panel`, key: id, filled: 'Batch' };
    },
  },
];

/** `answerGap` for a batch: one answer that applies to several tickets (the ticked ones). What and Why take the person's words only (`personsYes`). */
export function answerBatchGap(p: PoParams, ctx: PoHandlerContext): { message: string; echo: string; key: string; filled: string } {
  const b = needBatches(ctx.ports);
  const batchId = str(p, 'draftId');
  const gapId = str(p, 'gapId');
  if (str(p, 'answer') !== 'typed') throw new PoRefuse('invalid', 'A question of a batch is answered with typed words (for the type: Story, Defect or Task; for a possible existing ticket: new or skip).');
  const how = personsYes(ctx, answerText(p));
  const r = b.answer(batchId, gapId, str(p, 'text'), list(p, 'items'), how === 'panel' ? 'panel' : 'chat');
  if (!r.ok) throw new PoRefuse('invalid', r.message);
  return { message: r.message, echo: `You answered ${gapId} for ${list(p, 'items').length} ticket${list(p, 'items').length === 1 ? '' : 's'} of ${batchId} in the panel`, key: batchId, filled: 'Gaps' };
}

export { answerText };
