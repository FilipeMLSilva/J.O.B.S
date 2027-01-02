// The research run's actions, one registry entry each (command + chat tool + panel act, like every PO action). Research is READ-ONLY: none of these writes to
// Jira, so none asks for consent; each is `local` (it changes only J.O.B.S's own research state and spends model requests inside the budget caps).
//   researchRun        start researching a ticket or a draft (returns at once; the run goes on without the panel)
//   researchAnswerNow  draft the answer from what is found so far (marked partial)
//   researchStop       end the run and keep the findings the fixed checks made
// S5b puts the engine in every flow and adds the rest of the chat-first actions (accept fix, overrule with a reason, skip, re-run, the six switches).

import { personsYes } from './createActions.js';
import { PoRefuse } from './refuse.js';
import { lifecycleOp } from './boardActions.js';
import type { ParamSpec, PoActionDef, PoActionPorts, PoHandlerContext, PoParams } from './types.js';

const KEY: ParamSpec = { type: 'string', required: true, description: 'The Jira ticket key, for example SHOP-41, or a draft number such as "Ticket #7".', maxLength: 40, draftOk: true };
const JIRA_KEY = /^[A-Za-z][A-Za-z0-9_]+-\d+$/;
const str = (p: PoParams, name: string): string => String(p[name] ?? '');

const openIds = (ports: PoActionPorts, batchId: string): string[] => ports.drafts.items(batchId).filter((d) => d.status !== 'created' && d.status !== 'dropped' && d.status !== 'merged').map((d) => d.id);
const hasRun = (ports: PoActionPorts, id: string): boolean => !!ports.research?.summary?.(id);

const batchText = (p: PoParams, ports: PoActionPorts): string => {
  const n = openIds(ports, str(p, 'batchId')).filter((id) => !hasRun(ports, id)).length;
  return `Research the open tickets of ${str(p, 'batchId')}: ${n} run${n === 1 ? '' : 's'}, one per ticket, ${n} model request${n === 1 ? '' : 's'} at most (${n * 2} if an answer needs repairing). Read only: nothing is written to Jira`;
};

function port(ports: PoActionPorts): NonNullable<PoActionPorts['research']> {
  if (!ports.research) throw new PoRefuse('failed', 'Research is not available in this window yet, so nothing was started.');
  return ports.research;
}

/** The finding group (research found it on several open tickets of the batch) with this title. */
function findGroup(ports: PoActionPorts, batchId: string, title: string) {
  const want = title.trim().toLowerCase();
  return (ports.research?.groups?.(openIds(ports, batchId)) ?? []).find((g) => g.title.trim().toLowerCase() === want);
}

/** The person's reason as a quoted sentence: one full stop, whether or not they wrote it. */
const reasonSaid = (p: PoParams): string => `with your reason: "${str(p, 'reason').trim().replace(/[.\s]+$/, '')}".`;

/** ONE overrule of one finding on one ticket or draft, with the Refine by Devs tag for a blocker first: the single overrule and each ticket of a group go through this. */
async function overruleOne(ctx: PoHandlerContext, key: string, findingId: string, reason: string): Promise<{ ok: boolean; message: string; unavailable?: boolean }> {
  const consent = ctx.call.consent;
  let tagged = false;
  let draft = false;
  const r = await port(ctx.ports).overrule?.(key, findingId, reason, 'the product owner', {
    // An overruled BLOCKER adds Refine by Devs first, so the developers see it; if that cannot be written, nothing is overruled.
    before: async (blocker) => {
      if (!blocker) return undefined;
      // A draft is not in Jira yet: nothing to tag. Create adds the tag to the new ticket (an overruled blocker is on record).
      if (!JIRA_KEY.test(key)) {
        tagged = true;
        draft = true;
        return undefined;
      }
      if (!consent) return 'The person has not said yes, so nothing was overruled and the Refine by Devs tag was not added.';
      const out = await ctx.ports.writer.apply(lifecycleOp(ctx.ports, key, 'tag'), consent);
      if (out.kind === 'written') {
        tagged = true;
        return undefined;
      }
      return `Nothing was overruled: the Refine by Devs tag could not be added (${out.kind === 'refused' ? out.reason : out.message}). An overruled blocker has to reach the developers.`;
    },
  });
  if (!r) return { ok: false, message: 'Overruling is not available in this window yet.', unavailable: true };
  if (!r.ok) return { ok: false, message: r.message };
  return { ok: true, message: draft ? `${r.message} Refine by Devs is added when the ticket is created, so the developers see it.` : tagged ? `${r.message} Refine by Devs was added so the developers see it.` : r.message };
}

export const RESEARCH_ACTIONS: readonly PoActionDef[] = [
  {
    id: 'researchRun',
    title: 'Research a ticket',
    kind: 'local',
    description: 'Start researching a ticket or a draft: read the code, its history, the repo docs, Confluence and Jira, then check what the ticket says against them. Read only: nothing is written to Jira, and the temporary copy of the code is removed afterwards. It returns at once and goes on without the panel; the answer is a list of findings with citations.',
    params: { key: KEY },
    confirm: (p) => `Research ${str(p, 'key')} (read only)`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const r = await port(ports).start(key);
      if (!r.started) throw new PoRefuse('failed', r.message);
      return { message: r.message, echo: `You started research on ${key}`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'researchAnswerNow',
    title: 'Answer now',
    kind: 'local',
    description: 'Ask the research run on a ticket to answer from what it has found so far. The answer is marked partial. It uses one model request.',
    params: { key: KEY },
    confirm: (p) => `Answer ${str(p, 'key')} from what research has found so far`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const message = await port(ports).answerNow(key);
      return { message, echo: `You pressed Answer now on ${key}`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'researchStop',
    title: 'Stop research',
    kind: 'local',
    description: 'End the research run on a ticket and keep what the fixed checks found. Nothing is sent to the model.',
    params: { key: KEY },
    confirm: (p) => `Stop the research on ${str(p, 'key')}`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const message = await port(ports).stop(key);
      return { message, echo: `You stopped the research on ${key}`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'checkReadiness',
    title: 'Check the Definition of Ready',
    kind: 'local',
    description: 'List what is still open before a ticket is Ready to develop: What and Why confirmed by the person, research done on the current text (or skipped with a reason), no open blocker, every criterion testable, every edge case settled or with the developers, classification set, no unresolved duplicate. No score: a list of what is open, in plain words. Read only.',
    params: { key: KEY },
    confirm: (p) => `Check what is open on ${str(p, 'key')}`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const r = await port(ports).readiness?.(key);
      if (!r) throw new PoRefuse('failed', 'The Definition of Ready is not available in this window yet.');
      const open = r.lines.filter((l) => l.state === 'open');
      return { message: r.ready ? `${key} is Ready to develop: every line holds.` : `${key} is not ready. Open: ${open.map((l) => `${l.label} (${l.detail})`).join(' ')}`, data: { ready: r.ready, lines: r.lines }, echo: `You checked what is open on ${key}`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'overruleFinding',
    title: 'Overrule a research finding',
    kind: 'write',
    description: 'Overrule one finding of the research on a ticket, with a written reason the developers see. An overruled BLOCKER also adds the Refine by Devs tag to the ticket (a label write), so a contradiction cannot be waved away unseen; the confirmation says so before the click. The reason is required. Writes to Jira only for a blocker (the tag): the person is asked first.',
    params: { key: KEY, findingId: { type: 'string', required: true, description: 'The finding id from the research (shown in the Evidence tab).', maxLength: 80 }, reason: { type: 'string', required: true, description: 'Why the finding does not hold, in the person\'s own words. The developers see it.', maxLength: 600 } },
    confirm: (p) => `Overrule the research finding ${str(p, 'findingId')} on ${str(p, 'key')}, ${reasonSaid(p)} The developers see the reason. If it is a blocker, the Refine by Devs tag is added to ${str(p, 'key')} too`,
    // the person reads what was found, not its id; and whether the tag is written is known, not an "if"
    describe: (p, ports) => {
      const key = str(p, 'key');
      const f = ports.research?.finding?.(key, str(p, 'findingId'));
      const what = f ? `"${f.title}"` : str(p, 'findingId');
      const tag = !f ? ` If it is a blocker, the Refine by Devs tag is added to ${key} too` : f.severity === 'blocker' ? ` It is a blocker, so the Refine by Devs tag is added to ${key} too` : '';
      return `Overrule the research finding ${what} on ${key}, ${reasonSaid(p)} The developers see the reason.${tag}`;
    },
    async handler(p, ctx) {
      const key = str(p, 'key');
      const r = await overruleOne(ctx, key, str(p, 'findingId'), str(p, 'reason'));
      if (!r.ok) throw new PoRefuse(r.unavailable ? 'failed' : 'invalid', r.message);
      return { message: r.message, echo: `You overruled a research finding on ${key}`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'overruleGroup',
    title: 'Overrule a finding for a group of tickets',
    kind: 'write',
    description: 'Overrule ONE finding that research found on several tickets of a batch ("applies to N") with ONE written reason. The reason is recorded on each ticket in the same decision record a single overrule uses, so each ticket keeps its own entry; an overruled BLOCKER adds Refine by Devs to each ticket (when it is created, for a draft). Name the group by its title as the batch view shows it. Writes to Jira only for blockers on tickets already in Jira (the tag): the person is asked first.',
    params: {
      batchId: { type: 'string', required: true, description: 'The batch, for example Batch #3.', maxLength: 80, draftOk: true },
      group: { type: 'string', required: true, description: 'The title of the grouped finding, as the batch view lists it under "applies to N".', maxLength: 200 },
      reason: { type: 'string', required: true, description: "Why the finding does not hold for these tickets, in the person's own words. The developers see it on each ticket.", maxLength: 600 },
    },
    confirm: (p) => `Overrule the research finding "${str(p, 'group')}" on every ticket of ${str(p, 'batchId')} it applies to, ${reasonSaid(p)} The reason is recorded on each ticket and the developers see it. If it is a blocker, the Refine by Devs tag is added to each ticket too`,
    describe: (p, ports) => {
      const g = findGroup(ports, str(p, 'batchId'), str(p, 'group'));
      return `Overrule the research finding "${str(p, 'group')}" on ${g ? `${g.keys.length} tickets (${g.keys.join(', ')})` : 'every ticket it applies to'} of ${str(p, 'batchId')}, ${reasonSaid(p)} The reason is recorded on each ticket and the developers see it. If it is a blocker, the Refine by Devs tag is added to each ticket too`;
    },
    async handler(p, ctx) {
      const batchId = str(p, 'batchId');
      const g = findGroup(ctx.ports, batchId, str(p, 'group'));
      if (!g) throw new PoRefuse('nothing-found', `No finding "${str(p, 'group')}" applies to several open tickets of ${batchId}.`);
      const done: string[] = [];
      const failed: string[] = [];
      for (const key of g.keys) {
        const r = await overruleOne(ctx, key, g.findingIds[key]!, str(p, 'reason'));
        if (r.ok) done.push(key);
        else failed.push(`${key}: ${r.message}`);
      }
      if (done.length === 0) throw new PoRefuse('invalid', `Nothing was overruled. ${failed.join(' ')}`);
      return { message: `Overruled "${g.title}" on ${done.length} of ${g.keys.length} tickets (${done.join(', ')}); your reason is kept on each.${failed.length ? ` Not overruled: ${failed.join(' ')}` : ''}`, data: { overruled: done, failed }, echo: `You overruled one finding on ${done.length} tickets of ${batchId}`, key: batchId, filled: 'Evidence' };
    },
  },
  {
    id: 'skipResearch',
    title: 'Skip research',
    kind: 'local',
    description: 'Skip the research on a ticket. A reason is optional; it is recorded, and the PO Research section tells the developers research was skipped (with the reason when one was given).',
    params: { key: KEY, reason: { type: 'string', required: false, description: 'Optional: why research is not needed here, in the person\'s own words.', maxLength: 600 } },
    confirm: (p) => `Skip the research on ${str(p, 'key')}${str(p, 'reason') ? `: ${str(p, 'reason')}` : ''}`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const message = (await port(ports).skip?.(key, str(p, 'reason'), 'the product owner')) ?? 'Skipping is not available in this window yet.';
      return { message, echo: `You skipped the research on ${key}`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'researchRerun',
    title: 'Run research again',
    kind: 'local',
    description: 'Run the research on a ticket or draft again from scratch, reading every place again (use it after the text changed, or when a run was partial). Read only: nothing is written to Jira.',
    params: { key: KEY },
    confirm: (p) => `Run the research on ${str(p, 'key')} again (read only)`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const r = await port(ports).start(key, { fresh: true });
      if (!r.started) throw new PoRefuse('failed', r.message);
      return { message: r.message, echo: `You ran the research on ${key} again`, key, filled: 'Evidence' };
    },
  },
  {
    id: 'acceptFix',
    title: 'Accept a research fix',
    kind: 'local',
    description: 'Accept the fix a research finding proposes, on a DRAFT: it adds one acceptance criterion or one edge case, in the words of the finding, as an act of the person. It never touches What or Why (only the person writes the intent), and never writes to Jira. Editing a ticket that is already in Jira is done in Jira or in chat.',
    params: { key: KEY, findingId: { type: 'string', required: true, description: 'The finding id from the research.', maxLength: 80 } },
    confirm: (p) => `Accept the fix of finding ${str(p, 'findingId')} on ${str(p, 'key')}`,
    async handler(p, { ports }) {
      const key = str(p, 'key');
      const f = port(ports).finding?.(key, str(p, 'findingId'));
      if (!f) throw new PoRefuse('nothing-found', `There is no finding ${str(p, 'findingId')} on ${key}.`);
      if (!f.fix) throw new PoRefuse('invalid', 'This finding proposes no fix to accept.');
      if (f.fix.field !== 'acc' && f.fix.field !== 'edgeCase') throw new PoRefuse('invalid', 'This fix is about What, Why or the classification. Those are yours: say it in your own words.');
      if (JIRA_KEY.test(key)) throw new PoRefuse('invalid', `${key} is already in Jira: change its criteria or edge cases there, or ask in chat. Nothing was changed.`);
      const t = ports.tickets;
      if (!t) throw new PoRefuse('failed', 'The drafts are not available in this window.');
      try {
        t.person(key, f.fix.field === 'acc' ? { type: 'person-added-acc', text: f.fix.text } : { type: 'person-added-edge', text: f.fix.text });
      } catch (err) {
        throw new PoRefuse('invalid', err instanceof Error ? err.message : String(err));
      }
      return { message: `Added to ${f.fix.field === 'acc' ? 'the criteria' : 'the edge cases'} of ${key}. The research is now out of date: run it again.`, echo: `You accepted a research fix on ${key}`, key, filled: f.fix.field === 'acc' ? 'ACCs' : 'Edge cases' };
    },
  },
  {
    id: 'researchBatch',
    title: 'Research a batch',
    kind: 'local',
    description: 'Research every open ticket of a batch: ONE research run per ticket (one agent per ticket, each sees only its own ticket), read only. The number of runs and model requests is said before anything starts, and the person is asked first. Findings that apply to several tickets are listed once, with how many ("applies to N"). Run it again to see the grouped findings once the runs are done.',
    params: { batchId: { type: 'string', required: true, description: 'The batch number, for example Batch #3.', maxLength: 40 } },
    consentWhen: () => true,
    confirm: (p) => `Research the open tickets of ${str(p, 'batchId')}, one run each (read only)`,
    describe: (p, ports) => batchText(p, ports),
    async handler(p, ctx) {
      const { ports } = ctx;
      personsYes(ctx, batchText(p, ports));
      const batchId = str(p, 'batchId');
      const ids = openIds(ports, batchId);
      if (ids.length === 0) throw new PoRefuse('nothing-found', `${batchId} has no open ticket to research.`);
      const r = port(ports);
      const todo = ids.filter((id) => !hasRun(ports, id));
      const started: string[] = [];
      const notes: string[] = [];
      for (const id of todo) {
        const out = await r.start(id, { silent: true });
        if (out.started) started.push(id);
        else notes.push(`${id}: ${out.message}`);
      }
      const groups = r.groups?.(ids) ?? [];
      const grouped = groups.length ? ` Applies to several: ${groups.map((g) => `${g.title} (applies to ${g.keys.length})`).join('; ')}.` : '';
      return { message: `${started.length} of ${todo.length} research run${todo.length === 1 ? '' : 's'} started for ${batchId}, one per ticket${ids.length > todo.length ? `; ${ids.length - todo.length} already had one` : ''}. You can leave: they keep working.${notes.length ? ` ${notes.slice(0, 3).join(' ')}` : ''}${grouped}`, data: { started, groups }, echo: `You researched the tickets of ${batchId}`, key: batchId, filled: 'Evidence' };
    },
  },
  {
    id: 'setPoAutonomy',
    title: 'Set a PO autonomy switch',
    kind: 'local',
    description: 'Turn one of the six PO autonomy switches on or off: sync, researchFirst, exactMatches, linkDuplicates, settle, createWhenConfirmed. A switch is the standing consent of the person for its own step only, and every step it takes is logged. What is never automated (the intent, the answer to a question, creating an epic or a label, closing a ticket, editing the text of another person) stays with the person whatever the switches say. createWhenConfirmed is off by default and writes tickets without the last click: ask the person before turning it on.',
    params: { switch: { type: 'string', required: true, description: 'Which switch.', oneOf: ['sync', 'researchFirst', 'exactMatches', 'linkDuplicates', 'settle', 'createWhenConfirmed'] }, on: { type: 'boolean', required: true, description: 'true to turn it on, false to turn it off.' } },
    consentWhen: (p) => p.on === true && p.switch === 'createWhenConfirmed',
    confirm: (p) => `${p.on === true ? 'Turn on' : 'Turn off'} the PO autonomy switch ${str(p, 'switch')}${p.on === true && p.switch === 'createWhenConfirmed' ? ': tickets will be written to Jira without your last click, once every decision is confirmed and Research has no open blocker' : ''}`,
    async handler(p, ctx) {
      const { ports } = ctx;
      if (p.on === true && p.switch === 'createWhenConfirmed') personsYes(ctx, `Turn on the PO autonomy switch createWhenConfirmed: tickets will be written to Jira without your last click, once every decision is confirmed and Research has no open blocker`);
      if (!ports.autonomy) throw new PoRefuse('failed', 'The autonomy switches are not available in this window yet.');
      const message = await ports.autonomy.set(str(p, 'switch'), p.on === true);
      return { message, echo: `You set the ${str(p, 'switch')} switch`, filled: 'Autonomy' };
    },
  },
  {
    id: 'undoAutonomousAct',
    title: 'Undo an autonomous act',
    kind: 'local',
    description: 'Take back an applied Exact match on a draft, before the ticket is created. Once the ticket is written to Jira it cannot be undone from here.',
    params: { id: { type: 'string', required: true, description: 'The id of the act, from the autonomy log.', maxLength: 60 } },
    confirm: (p) => `Undo the autonomous act ${str(p, 'id')}`,
    async handler(p, { ports }) {
      if (!ports.autonomy) throw new PoRefuse('failed', 'The autonomy log is not available in this window yet.');
      const r = ports.autonomy.undo(str(p, 'id'));
      if (!r.ok) throw new PoRefuse('invalid', r.message);
      return { message: r.message, echo: 'You undid an autonomous act', filled: 'Autonomy' };
    },
  },
];
