// The Create actions (a single ticket), one registry entry each: the same three doors as every other PO action (command, chat tool, panel act).
// A handler is a short function over the ports; it never talks to Jira itself: a Jira write is `ports.writer.apply(op, consent)`, the one writer.
//
// What puts words in What and Why: ONLY `fillSection` and `acceptSuggestion`, and only for a person: the panel is the person (they typed
// or clicked there); from a chat tool or a command the call counts with the person's yes for exactly the words shown (`personsYes`). A model path that proposes
// (`proposeSection`) can only put a suggestion BESIDE the person's text: the store has no door for it into the field (po/create/store.ts).

import { pickTeam, sameNameText } from '../../jira/team.js';
import { validateTitle } from '../create/model.js';
import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { PoRefuse } from './refuse.js';
import { draftIsOpen, type ParamSpec, type PoActionDef, type PoActionPorts, type PoHandlerContext, type PoParams, type PoTicketPort, type TicketDraftView } from './types.js';

const str = (p: PoParams, name: string): string => String(p[name] ?? '');
const list = (p: PoParams, name: string): string[] => (Array.isArray(p[name]) ? (p[name] as string[]) : []);
const words = (items: readonly string[]): string => items.map((s) => `"${s}"`).join(', ');
const TEXT = (what: string): ParamSpec => ({ type: 'string', required: true, description: what, maxLength: 4000 });

const DRAFT: ParamSpec = { type: 'string', required: true, description: 'The draft number, for example Ticket #8.', maxLength: 40, draftOk: true };
const SECTION_WORD: Readonly<Record<string, string>> = { what: 'What', why: 'Why', title: 'Title', edgeCases: 'Edge cases', accs: 'ACCs', classification: 'Classification', gaps: 'the gaps' };
const shown = (t: string): string => (t.length > 600 ? `${t.slice(0, 597)}...` : t);
const draftNo = (p: PoParams): string => str(p, 'draftId');
const isWhatWhy = (section: string): boolean => section === 'what' || section === 'why';

const needTickets = (ports: PoActionPorts): PoTicketPort => {
  if (!ports.tickets) throw new PoRefuse('failed', 'Creating tickets is not available in this window yet, so nothing was done.');
  return ports.tickets;
};

/**
 * The person's own words, or nothing. A panel act IS the person (they typed or clicked there). From a chat tool or a command the call counts only with the
 * person's yes for exactly the text shown (the native Allow of VS Code), so a model cannot put its words in What or Why on its own.
 */
export function personsYes(ctx: PoHandlerContext, text: string): 'panel' | 'consent' {
  if (ctx.call.origin === 'panel') return 'panel';
  const c = ctx.call.consent;
  if (c && c.text === text && (c.via === 'tool-confirmation' || c.via === 'command-confirmed')) return 'consent';
  throw new PoRefuse('no-consent', 'What and Why are written by the person only. Nothing was changed: the person has not said yes to these exact words.');
}

function draftOf(ports: PoActionPorts, id: string): TicketDraftView {
  const d = needTickets(ports).get(id);
  if (!d) throw new PoRefuse('nothing-found', `There is no draft ${id}.`);
  if (d.status === 'created') throw new PoRefuse('invalid', `${id} is already created${d.createdKey ? ` as ${d.createdKey}` : ''}, so it is no longer a draft.`);
  return d;
}

const acceptText = (id: string, section: 'what' | 'why', suggestion: string | undefined): string => `Use the suggested words for ${SECTION_WORD[section]} of ${id} as your own: "${shown(suggestion ?? '')}"`;
const confirmText = (id: string, d: Pick<TicketDraftView, 'what' | 'why'> | undefined): string => `Confirm that What and Why of ${id} say what you mean. What: "${shown(d?.what ?? '')}" Why: "${shown(d?.why ?? '')}"`;

/** A plain refusal from the store ("An edge case needs words.") becomes a refusal of the action. */
function asInvalid(run: () => void): void {
  try {
    run();
  } catch (err) {
    throw new PoRefuse('invalid', err instanceof Error ? err.message : String(err));
  }
}

export const CREATE_ACTIONS: readonly PoActionDef[] = [
  {
    id: 'newTicket',
    title: 'New ticket',
    kind: 'local',
    description: 'Start a new ticket draft ("Ticket #n"): it stays on this machine until the person creates it in Jira. Opens the draft in the panel. Writes nothing to Jira.',
    params: {
      project: { type: 'string', description: 'The Jira project key, for example SHOP. Leave out for the first configured project.', maxLength: 20 },
      fromKey: { type: 'string', description: 'An EXISTING unfinished ticket (for example SHOP-12) to finish from this draft: Create then UPDATES that ticket and makes no new one. Leave out for a new ticket.', maxLength: 40 },
      fromAdhoc: {
        type: 'string',
        description: "The ad-hoc work this ticket is for, as the cockpit names it (for example Ad-Hoc #14) or its J.O.B.S id: proposals (proposeSection, and section gaps) then draw on that work's chat, commits and diff. Leave out otherwise.",
        maxLength: 120,
      },
    },
    confirm: () => 'Start a new ticket draft',
    async handler(p, { ports }) {
      const t = needTickets(ports);
      const project = str(p, 'project').toUpperCase() || undefined;
      if (project && !t.projects().includes(project)) throw new PoRefuse('invalid', `${project} is not one of the configured projects (${t.projects().join(', ') || 'none yet: set jobs.po.projects'}).`);
      if (!project && t.projects().length === 0) throw new PoRefuse('invalid', 'No project is configured (jobs.po.projects), so there is no project to write the ticket in.');
      const fromKey = str(p, 'fromKey').toUpperCase();
      if (fromKey && !/^[A-Z][A-Z0-9_]*-\d+$/.test(fromKey)) throw new PoRefuse('invalid', `${fromKey} is not a ticket key.`);
      if (fromKey && !project && !t.projects().includes(fromKey.split('-')[0]!)) throw new PoRefuse('invalid', `${fromKey} is not in a configured project (${t.projects().join(', ') || 'none yet: set jobs.po.projects'}).`);
      const fromAdhoc = str(p, 'fromAdhoc').trim();
      if (fromKey && fromAdhoc) throw new PoRefuse('invalid', 'A draft either finishes an existing ticket (fromKey) or is started from ad-hoc work (fromAdhoc), not both.');
      let d: TicketDraftView;
      try {
        d = t.start(project ?? (fromKey ? fromKey.split('-')[0] : undefined), fromKey ? { updates: fromKey } : fromAdhoc ? { adhoc: fromAdhoc } : undefined);
      } catch (err) {
        throw new PoRefuse('invalid', err instanceof Error ? err.message : String(err));
      }
      return {
        message: fromKey
          ? `${d.id} is started to finish ${fromKey} and open in the panel. Create will UPDATE ${fromKey}, not make a new ticket. Nothing is changed in Jira yet.`
          : fromAdhoc
            ? `${d.id} is started in ${d.project} from the ad-hoc work ${fromAdhoc} and open in the panel. Nothing is in Jira yet. Next: proposeSection with section gaps suggests What and Why from that work; the person uses or rewrites them and confirms, then the same call fills the rest.`
            : `${d.id} is started in ${d.project} and open in the panel. Nothing is in Jira yet. Next: ask the person for What and Why, in their own words, one question at a time.`,
        data: { draftId: d.id },
        echo: `You started ${d.id} in the panel`,
        key: d.id,
        filled: 'Template',
      };
    },
  },
  {
    id: 'fillSection',
    title: 'Fill a section',
    kind: 'local',
    description:
      "Put words in What, Why or Title of a ticket draft. What and Why are written by the person only: use them ONLY to quote the person's own words from their message, exactly as they wrote them; the person is asked to agree to those exact words, and never put a suggestion of your own there (proposeSection only shows a suggestion). Title is short, direct, with no special characters. Writes nothing to Jira.",
    params: { draftId: DRAFT, section: { type: 'string', required: true, description: 'what, why or title.', oneOf: ['what', 'why', 'title'] }, text: TEXT('The words, as the person wrote them (What, Why), or the short title.') },
    consentWhen: (p) => isWhatWhy(str(p, 'section')),
    confirm: (p) => (isWhatWhy(str(p, 'section')) ? `Put these words, which you wrote, in ${SECTION_WORD[str(p, 'section')]} of ${draftNo(p)}: "${shown(str(p, 'text'))}"` : `Set the title of ${draftNo(p)} to "${shown(str(p, 'text'))}"`),
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      draftOf(ctx.ports, id);
      const section = str(p, 'section') as 'what' | 'why' | 'title';
      if (isWhatWhy(section)) {
        const how = personsYes(ctx, this.confirm(p));
        asInvalid(() => void t.person(id, { type: how === 'panel' ? 'person-typed' : 'person-chat-quote', section, text: str(p, 'text') }));
      } else if (ctx.call.origin === 'panel') {
        asInvalid(() => void t.person(id, { type: 'person-typed', section, text: str(p, 'text') }));
      } else {
        const v = validateTitle(str(p, 'text'));
        if (!v.ok) throw new PoRefuse('invalid', v.why);
        t.person(id, { type: 'person-typed', section: 'title', text: v.title });
      }
      return { message: `${SECTION_WORD[section]} of ${id} is set.`, echo: `You wrote ${SECTION_WORD[section]} of ${id} in the panel`, key: id, filled: SECTION_WORD[section] };
    },
  },
  {
    id: 'acceptSuggestion',
    title: 'Use the suggestion',
    kind: 'local',
    description: "Put the suggestion that sits beside the person's text into What or Why. Only the person's own yes does it: in the panel their click, in chat the confirmation shows the exact words. Writes nothing to Jira.",
    params: { draftId: DRAFT, section: { type: 'string', required: true, description: 'what or why.', oneOf: ['what', 'why'] } },
    consentWhen: () => true,
    confirm: (p) => `Use the suggested words for ${SECTION_WORD[str(p, 'section')]} of ${draftNo(p)}`,
    describe: (p, ports) => acceptText(draftNo(p), str(p, 'section') as 'what' | 'why', ports.tickets?.get(draftNo(p))?.suggestions[str(p, 'section') as 'what' | 'why']),
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      const d = draftOf(ctx.ports, id);
      const section = str(p, 'section') as 'what' | 'why';
      if (!d.suggestions[section]) throw new PoRefuse('nothing-found', `There is no suggestion for ${SECTION_WORD[section]} of ${id}. Ask for one with proposeSection first.`);
      personsYes(ctx, acceptText(id, section, d.suggestions[section]));
      asInvalid(() => void t.person(id, { type: 'person-accepted-suggestion', section }));
      return { message: `${SECTION_WORD[section]} of ${id} now has the suggested words, as the person's own.`, echo: `You used the suggestion for ${SECTION_WORD[section]} of ${id} in the panel`, key: id, filled: SECTION_WORD[section] };
    },
  },
  {
    id: 'confirmWhatWhy',
    title: 'Confirm What and Why',
    kind: 'local',
    description: "The person confirms that What and Why say what they mean, as they are now. No other section is proposed before this. Only the person's own yes does it. Writes nothing to Jira.",
    params: { draftId: DRAFT },
    consentWhen: () => true,
    confirm: (p) => `Confirm What and Why of ${draftNo(p)}`,
    describe: (p, ports) => confirmText(draftNo(p), ports.tickets?.get(draftNo(p))),
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      const d = draftOf(ctx.ports, id);
      personsYes(ctx, confirmText(id, d));
      asInvalid(() => void t.person(id, { type: 'person-confirmed-intent' }));
      return { message: `What and Why of ${id} are confirmed. The other sections can be proposed now.`, echo: `You confirmed What and Why of ${id} in the panel`, key: id, filled: 'What' };
    },
  },
  {
    id: 'proposeSection',
    title: 'Propose a section',
    kind: 'local',
    description:
      "Ask the model to propose one section of a ticket draft from What and Why: title, edgeCases, accs or classification (a priority), or gaps: every EMPTY section at once, one after the other (Fill the gaps). For what or why it only shows a SUGGESTION beside the person's own text (or beside an empty field, drawn from the other half or from the ad-hoc work the draft was started from); the person keeps their words unless they accept it. Everything but a what/why suggestion waits until the person confirmed What and Why. Uses model credits. Writes nothing to Jira.",
    params: { draftId: DRAFT, section: { type: 'string', required: true, description: 'what, why, title, edgeCases, accs, classification, or gaps for every empty section.', oneOf: ['what', 'why', 'title', 'edgeCases', 'accs', 'classification', 'gaps'] } },
    confirm: (p) => (str(p, 'section') === 'gaps' ? `Fill the gaps of ${draftNo(p)}` : `Propose ${SECTION_WORD[str(p, 'section')]} for ${draftNo(p)}`),
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      draftOf(ctx.ports, id);
      const section = str(p, 'section');
      if (section === 'gaps' && !t.proposeGaps) throw new PoRefuse('invalid', 'Filling the gaps is not available in this window, so nothing was proposed.');
      const r = section === 'gaps' ? await t.proposeGaps!(id) : await t.propose(id, section);
      if (!r.ok) throw new PoRefuse('invalid', r.message);
      return { message: r.message, echo: section === 'gaps' ? `You asked the agent to fill the gaps of ${id} in the panel` : `You asked for a proposal for ${SECTION_WORD[section]} of ${id} in the panel`, key: id, filled: section === 'gaps' ? 'Template' : SECTION_WORD[section] };
    },
  },
  {
    id: 'addItem',
    title: 'Add an item',
    kind: 'local',
    description: 'Add one edge case or one acceptance criterion (ACC) the person gave, in their words, to a ticket draft. An edge case the person gave is Settled unless state says inconclusive. Writes nothing to Jira.',
    params: {
      draftId: DRAFT,
      section: { type: 'string', required: true, description: 'edgeCases or accs.', oneOf: ['edgeCases', 'accs'] },
      text: TEXT('The edge case or the acceptance criterion.'),
      state: { type: 'string', description: 'For an edge case: settled (default) or inconclusive (the developers will refine it).', oneOf: ['settled', 'inconclusive'] },
    },
    confirm: (p) => `Add to ${SECTION_WORD[str(p, 'section')]} of ${draftNo(p)}`,
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      draftOf(ctx.ports, id);
      const section = str(p, 'section');
      asInvalid(() => void (section === 'edgeCases' ? t.person(id, { type: 'person-added-edge', text: str(p, 'text'), ...(p.state ? { state: str(p, 'state') } : {}) }) : t.person(id, { type: 'person-added-acc', text: str(p, 'text') })));
      return { message: `Added to ${SECTION_WORD[section]} of ${id}.`, echo: `You added to ${SECTION_WORD[section]} of ${id} in the panel`, key: id, filled: SECTION_WORD[section] };
    },
  },
  {
    id: 'markEdgeCase',
    title: 'Mark an edge case',
    kind: 'local',
    description: 'Mark one edge case of a ticket draft Settled or Inconclusive. Inconclusive means the developers refine it: the ticket is then created with the refine-by-devs label (and never otherwise). Writes nothing to Jira.',
    params: { draftId: DRAFT, number: { type: 'string', required: true, description: 'Which edge case, counting from 1.', maxLength: 4 }, state: { type: 'string', required: true, description: 'settled or inconclusive.', oneOf: ['settled', 'inconclusive'] } },
    confirm: (p) => `Mark edge case ${str(p, 'number')} of ${draftNo(p)} ${str(p, 'state')}`,
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      draftOf(ctx.ports, id);
      const n = Number(str(p, 'number'));
      if (!Number.isInteger(n) || n < 1) throw new PoRefuse('invalid', 'The edge case number counts from 1.');
      asInvalid(() => void t.person(id, { type: 'person-marked-edge', index: n - 1, state: str(p, 'state') }));
      return { message: `Edge case ${n} of ${id} is ${str(p, 'state')}.`, echo: `You marked edge case ${n} of ${id} ${str(p, 'state')} in the panel`, key: id, filled: 'Edge cases' };
    },
  },
  {
    id: 'markNoEdgeCases',
    title: 'No edge cases foreseen',
    kind: 'local',
    description: 'The person says no edge case is foreseen for this ticket draft, so the section is complete without any. Writes nothing to Jira.',
    params: { draftId: DRAFT, none: { type: 'boolean', description: 'false takes the statement back.' } },
    confirm: (p) => `No edge case is foreseen for ${draftNo(p)}`,
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      draftOf(ctx.ports, id);
      const none = p.none !== false;
      t.person(id, { type: 'person-edge-none', none });
      return { message: none ? `${id} has no edge case foreseen.` : `${id} may have edge cases again.`, echo: `You said no edge case is foreseen for ${id} in the panel`, key: id, filled: 'Edge cases' };
    },
  },
  {
    id: 'removeItem',
    title: 'Remove an item',
    kind: 'local',
    description: 'Remove one edge case or one acceptance criterion from a ticket draft. Writes nothing to Jira.',
    params: { draftId: DRAFT, section: { type: 'string', required: true, description: 'edgeCases or accs.', oneOf: ['edgeCases', 'accs'] }, number: { type: 'string', required: true, description: 'Which one, counting from 1.', maxLength: 4 } },
    confirm: (p) => `Remove item ${str(p, 'number')} from ${SECTION_WORD[str(p, 'section')]} of ${draftNo(p)}`,
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      draftOf(ctx.ports, id);
      const n = Number(str(p, 'number'));
      if (!Number.isInteger(n) || n < 1) throw new PoRefuse('invalid', 'The number counts from 1.');
      t.person(id, { type: str(p, 'section') === 'edgeCases' ? 'person-removed-edge' : 'person-removed-acc', index: n - 1 });
      return { message: `Removed item ${n} from ${SECTION_WORD[str(p, 'section')]} of ${id}.`, echo: `You removed an item of ${id} in the panel`, key: id, filled: SECTION_WORD[str(p, 'section')] };
    },
  },
  {
    id: 'classify',
    title: 'Classify the ticket',
    kind: 'local',
    description:
      'Set the priority, epic, labels or components of a ticket draft. Epics, labels and components are the ones in use in that project (the panel lists them); a new label is just a word with no spaces. No values means None. A NEW epic or component is a Jira write: use createEpic or createComponent. Writes nothing to Jira.',
    params: {
      draftId: DRAFT,
      field: { type: 'string', required: true, description: 'priority, epic, labels or components.', oneOf: ['priority', 'epic', 'labels', 'components'] },
      values: { type: 'string[]', description: 'The choice: one priority name, one epic key (for example SHOP-9), or the label / component names. Leave out for None.' },
    },
    confirm: (p) => `Set the ${str(p, 'field')} of ${draftNo(p)}`,
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      const d = draftOf(ctx.ports, id);
      const field = str(p, 'field');
      const values = list(p, 'values');
      const lists = await t.lists(d.project);
      if (field === 'priority') {
        if (values.length > 1) throw new PoRefuse('invalid', 'A ticket has one priority.');
        const v = values[0];
        const exact = v ? lists.priorities.find((x) => x.toLowerCase() === v.toLowerCase()) : undefined;
        if (v && lists.priorities.length && !exact) throw new PoRefuse('invalid', `${v} is not a priority of this Jira (${lists.priorities.join(', ')}).`);
        t.person(id, { type: 'person-set-priority', value: v ? (exact ?? v) : undefined });
      } else if (field === 'epic') {
        if (values.length > 1) throw new PoRefuse('invalid', 'A ticket has one epic.');
        const key = values[0]?.toUpperCase();
        if (key && !/^[A-Z][A-Z0-9_]*-\d{1,9}$/.test(key)) throw new PoRefuse('invalid', `"${values[0]}" is not an epic key like SHOP-9.`);
        const known = key ? lists.epics.find((e) => e.key === key) : undefined;
        if (key && lists.epics.length && !known) throw new PoRefuse('invalid', `${key} is not an epic in use in ${d.project}. Pick one from the list, or make a new epic with createEpic.`);
        t.person(id, { type: 'person-set-epic', epic: key ? { key, ...(known ? { summary: known.summary } : {}) } : undefined });
      } else {
        const bad = field === 'labels' ? values.find((v) => /\s/.test(v)) : undefined;
        if (bad) throw new PoRefuse('invalid', `A label cannot contain spaces ("${bad}"). Use a hyphen instead.`);
        if (field === 'components') {
          const stray = values.filter((v) => lists.components.length > 0 && !lists.components.some((c) => c.toLowerCase() === v.toLowerCase()));
          if (stray.length) throw new PoRefuse('invalid', `${words(stray)} ${stray.length === 1 ? 'is' : 'are'} not a component of ${d.project}. Pick from the list, or make a new component with createComponent.`);
        }
        t.person(id, field === 'labels' ? { type: 'person-set-labels', labels: values } : { type: 'person-set-components', components: values.map((v) => lists.components.find((c) => c.toLowerCase() === v.toLowerCase()) ?? v) });
      }
      const label = field.charAt(0).toUpperCase() + field.slice(1);
      return { message: values.length ? `${label} set to ${words(values)}.` : `${label} cleared.`, echo: `You set the ${field} of ${id} in the panel`, key: id, filled: 'Classification' };
    },
  },
  {
    id: 'createEpic',
    title: 'Create a new epic',
    kind: 'write',
    description: "Make a NEW epic in the draft's project and put the draft under it. A Jira write of its own (the ticket itself is created later): the person is asked first. Jira may refuse; the answer says why.",
    params: { draftId: DRAFT, name: { type: 'string', required: true, description: "The epic's name.", maxLength: 120 } },
    confirm: (p) => `Create a new epic "${str(p, 'name')}" in the project of ${draftNo(p)} in Jira, and put ${draftNo(p)} under it`,
    describe: (p, ports) => `Create a new epic "${str(p, 'name')}" in ${ports.tickets?.get(draftNo(p))?.project ?? 'the project'} in Jira, and put ${draftNo(p)} under it`,
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      const d = draftOf(ctx.ports, id);
      const name = str(p, 'name').replace(/\s+/g, ' ').trim();
      if (!name) throw new PoRefuse('invalid', 'The epic needs a name.');
      const consent = ctx.call.consent;
      if (!consent) throw new PoRefuse('no-consent', 'The person has not said yes, so nothing was written.');
      const out = await ctx.ports.writer.apply({ kind: 'createEpic', key: id, project: d.project, name }, consent);
      if (out.kind === 'refused') throw new PoRefuse('failed', out.reason);
      if (out.kind === 'failed') throw new PoRefuse('failed', `Jira did not take the epic: ${out.message}`);
      if (!out.createdKey) throw new PoRefuse('failed', "Jira did not say the new epic's key, so the draft was not changed. Look for it in Jira.");
      t.person(id, { type: 'person-set-epic', epic: { key: out.createdKey, summary: name } });
      return { message: `The epic ${out.createdKey} "${name}" is created and ${id} is under it.`, echo: `You created the epic ${out.createdKey} in the panel`, key: id, filled: 'Classification' };
    },
  },
  {
    id: 'createComponent',
    title: 'Create a new component',
    kind: 'write',
    description: "Make a NEW component in the draft's project and add it to the draft. A Jira write that needs the project administrator right: the person is asked first, and when Jira refuses the answer says so in plain words.",
    params: { draftId: DRAFT, name: { type: 'string', required: true, description: "The component's name.", maxLength: 120 } },
    confirm: (p) => `Create a new component "${str(p, 'name')}" in the project of ${draftNo(p)} in Jira, and add it to ${draftNo(p)}`,
    describe: (p, ports) => `Create a new component "${str(p, 'name')}" in ${ports.tickets?.get(draftNo(p))?.project ?? 'the project'} in Jira, and add it to ${draftNo(p)}`,
    async handler(p, ctx) {
      const t = needTickets(ctx.ports);
      const id = draftNo(p);
      const d = draftOf(ctx.ports, id);
      const name = str(p, 'name').replace(/\s+/g, ' ').trim();
      if (!name) throw new PoRefuse('invalid', 'The component needs a name.');
      const consent = ctx.call.consent;
      if (!consent) throw new PoRefuse('no-consent', 'The person has not said yes, so nothing was written.');
      const out = await ctx.ports.writer.apply({ kind: 'createComponent', key: id, project: d.project, name }, consent);
      if (out.kind === 'refused') throw new PoRefuse('failed', out.reason);
      if (out.kind === 'failed') throw new PoRefuse('failed', `Jira did not take the component: ${out.message}`);
      t.person(id, { type: 'person-set-components', components: [...d.classification.components, name] });
      return { message: `The component "${name}" is created in ${d.project} and ${id} has it.`, echo: `You created the component ${name} in the panel`, key: id, filled: 'Classification' };
    },
  },
  {
    id: 'discardDraft',
    title: 'Discard a ticket draft',
    kind: 'local',
    description: 'Discard a ticket draft: it is deleted on this machine. Nothing in Jira is touched; a ticket already created, or one of a batch, is not discarded this way. The person is asked first.',
    params: { draftId: DRAFT },
    consentWhen: () => true,
    confirm: (p) => `Discard ${draftNo(p)}: delete the draft on this machine. Nothing in Jira is touched`,
    async handler(p, ctx) {
      const id = draftNo(p);
      const t = needTickets(ctx.ports);
      if (!t.discard) throw new PoRefuse('invalid', 'This window cannot discard drafts.');
      personsYes(ctx, this.confirm(p));
      const r = t.discard(id);
      if (!r.ok) throw new PoRefuse('nothing-found', r.message);
      return { message: r.message, echo: `You discarded ${id} in the panel`, key: id };
    },
  },
  {
    id: 'saveDraft',
    title: 'Save the draft',
    kind: 'local',
    description: 'Save a ticket draft now. It is saved on every change anyway; this only says so. Writes nothing to Jira.',
    params: { draftId: DRAFT },
    confirm: (p) => `Save ${draftNo(p)}`,
    async handler(p, ctx) {
      const id = draftNo(p);
      draftOf(ctx.ports, id);
      return { message: `${id} is saved on this machine. It is not in Jira.`, echo: `You saved ${id} in the panel`, key: id };
    },
  },
  {
    // The Plans team (Advanced Roadmaps). On a draft it is the draft's (written with the ticket when it is created); on a ticket it is a Jira write.
    id: 'setTeam',
    title: 'Set the team',
    kind: 'write',
    description:
      "Set the team (the Team field of Jira's Plans tab) of a ticket draft, of every ticket of a batch, or of a ticket in Jira: a team name or id in use on this Jira, or none for no team. Use it when Create asks which team owns a ticket. On a draft nothing is written to Jira until the ticket is created; on a ticket it is a Jira write. The person is asked first.",
    params: {
      key: { type: 'string', required: true, maxLength: 40, draftOk: true, description: 'The Jira ticket key, for example SHOP-41, or a draft that is not in Jira yet: Ticket #7, or Batch #3 for every ticket of that batch.' },
      team: { type: 'string', required: true, description: 'The team as Jira shows it, for example Falcon Team, or its id, for example 501. "none" for no team.', maxLength: 120 },
    },
    confirm: (p) => {
      const key = str(p, 'key');
      const none = /^(none|no team|no)$/i.test(str(p, 'team'));
      if (DRAFT_NUMBER_RE.test(key)) return none ? `Create ${key} with no team (nothing is written to Jira now)` : `Give ${key} the team ${str(p, 'team')} (nothing is written to Jira now: it goes with the ticket when it is created)`;
      return none ? `Take the team off ${key} in Jira` : `Set the team of ${key} to ${str(p, 'team')} in Jira`;
    },
    async handler(p, ctx) {
      const key = str(p, 'key');
      const asked = str(p, 'team').trim();
      const none = /^(none|no team|no)$/i.test(asked);
      const tickets = ctx.ports.tickets;
      const drafts = /^Batch #\d+$/.test(key) ? ctx.ports.drafts.items(key).filter(draftIsOpen).map((d) => d.id) : DRAFT_NUMBER_RE.test(key) ? [key] : [];
      const project = drafts.length ? (tickets?.get(drafts[0]!)?.project ?? ctx.ports.drafts.draft(drafts[0]!)?.project ?? '') : key.split('-')[0]!;
      let team: { id: string; name: string } | null = null;
      if (!none) {
        const lists = project && tickets ? await tickets.lists(project).catch(() => undefined) : undefined;
        if (tickets && lists && !lists.team) throw new PoRefuse('invalid', 'This Jira has no Team field (Advanced Roadmaps) J.O.B.S can read, so no team was set.');
        const known = lists?.team?.known ?? [];
        const got = pickTeam(known, asked);
        if (got && 'several' in got) throw new PoRefuse('invalid', `No team was set: ${sameNameText(asked, got.several)}.`);
        team = got ?? null;
        if (!team) throw new PoRefuse('invalid', `No team "${asked}" is in use on this Jira's recent tickets${known.length ? `. Teams in use: ${known.slice(0, 12).map((t) => t.name).join(', ')}` : ''}. Name one of them, or give the team's id.`);
      }
      if (DRAFT_NUMBER_RE.test(key)) {
        if (!tickets) throw new PoRefuse('failed', 'Creating tickets is not available in this window yet, so nothing was done.');
        if (!drafts.length) throw new PoRefuse('nothing-found', `${key} has no ticket left to create.`);
        for (const id of drafts) {
          if (!tickets.get(id)) throw new PoRefuse('nothing-found', `There is no draft ${id}.`);
          tickets.person(id, { type: 'person-set-team', team });
        }
        const said = team ? `the team ${team.name}` : 'no team';
        return { message: `${key} ${drafts.length > 1 ? `(${drafts.length} tickets) ` : ''}will be created with ${said}.`, echo: `You set ${said} for ${key} in the panel`, key, filled: 'Classification' };
      }
      const consent = ctx.call.consent;
      if (!consent) throw new PoRefuse('no-consent', 'The person has not said yes, so nothing was written.');
      const out = await ctx.ports.writer.apply({ kind: 'team', key, team }, consent);
      if (out.kind === 'refused') throw new PoRefuse('failed', out.reason);
      if (out.kind === 'failed') throw new PoRefuse('failed', `Jira did not take it: ${out.message}`);
      return { message: team ? `${key} is now in the team ${team.name}.` : `${key} has no team now.`, echo: team ? `You set the team of ${key} to ${team.name} in the panel` : `You took the team off ${key} in the panel`, key, filled: 'Review' };
    },
  },
];

/** The question for creating a Create-template draft: its title, project, what goes with it, and the one fact that it goes to the backlog. */
/** The yes for finishing an EXISTING ticket from a draft: what is replaced and what is left alone. */
export function ticketUpdateText(d: { id: string; summary: string; updates: string; criteria?: string[]; fingerprint?: string }): string {
  const n = d.criteria?.length ?? 0;
  return `Update ${d.updates} from ${d.id}: its title becomes "${d.summary}" and its description is replaced by the draft's, with ${n} acceptance criteri${n === 1 ? 'on' : 'a'} in its Acceptance Criteria checklist (as a section of the description when this Jira has none) (draft version ${d.fingerprint ?? ''}). Its priority, epic, labels and components are left as they are; no new ticket is made`;
}

export function ticketCreateText(d: { id: string; summary: string; project: string; priority?: string; epic?: string; labels?: string[]; components?: string[]; team?: string | null; teamName?: string; criteria?: string[]; fingerprint?: string }): string {
  const bits = [
    // The team the person picked (the project's own team is said by the panel and the chat; it is not part of this yes)
    d.team === null ? 'no team' : d.team ? `team ${d.teamName ?? d.team}` : '',
    d.priority ? `priority ${d.priority}` : '',
    d.epic ? `epic ${d.epic}` : '',
    d.labels?.length ? `label${d.labels.length === 1 ? '' : 's'} ${words(d.labels)}` : '',
    d.components?.length ? `component${d.components.length === 1 ? '' : 's'} ${words(d.components)}` : '',
  ].filter(Boolean);
  const n = d.criteria?.length ?? 0;
  return `Create "${d.summary}" (${d.id}) in ${d.project} in Jira: it goes to the backlog${bits.length ? `, with ${bits.join(', ')}` : ''}, and ${n} acceptance criteri${n === 1 ? 'on' : 'a'} (draft version ${d.fingerprint ?? ''})`;
}
