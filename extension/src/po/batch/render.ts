// The Batch view's HTML (one pasted list, many tickets). Pure strings, no `vscode`; every dynamic string goes through `esc`.
// The page is the single
// creation page's, for several tickets. Its header (Back and the place, "Batch · <list>", the Source / Split / Standardise / Gaps / Review & create steps;
// Create tickets (N) the primary, Open in chat, Save, Discard batch top right in Dev's buttons, the line under them saying what Create writes); its "What's
// left" focus panel (`sidePanel.ts`: what blocks which tickets, one action per row, then "Shared by all N" with the same pickers); ONE compact question card at
// a time (the type for all, then each grouped question, asked once); the tickets as one compact summary line, Dev's selection and collapsed rows, a row
// opening into the SAME sections as a single draft (the Create view's template: Title, What, Why, Acceptance criteria, Edge cases, Details, with "Same as
// the batch" as the default in Details; a Defect keeps its own fields). Running acts spin in place (Creating…, Standardising…).
//
// Clicks are `data-act="po-batch"` (what, which ticket or question, the text of the box it names, and the ticked tickets the page collects); the shared
// pickers draw Create's own picker markup with the batch's act; an open row's template clicks are the Create view's (`po-draft`, for that ticket).

import { busyLine } from '../../ui/busy.js';
import { esc, SUMMARY_CHEV } from '../../cockpit/focus.js';
import { badgeOf, btn, ICON_BACK, ICON_PLUS } from '../cockpit/render.js';
import type { ProjectLists } from '../actions/types.js';
import { LIFECYCLE_STAGES, type FilledFromChat } from '../cockpit/types.js';
import { helpRow, sidePanel, SPIN, withPanel } from '../cockpit/sidePanel.js';
import { poCrumb } from '../cockpit/crumb.js';
import { typeChip } from '../boards/typeChip.js';
import { batchGaps, typeChosen, DEFECT_FIELDS, DEFECT_LABEL, ISSUE_TYPES, slugOf, validateTitle, type TicketDraft } from '../create/model.js';
import { fieldNamedIn } from '../create/refusal.js';
import { filledTag } from '../filledTag.js';
import { chipTone, decision, field, hint, impact, menu, mi, pick, removable, textbox, type PickerId } from '../create/render.js';
import { BATCH_STEPS, type BatchViewData, type GapGroup } from './service.js';
import type { ShapeKind } from './shape.js';

export interface BatchViewState {
  /** The page Back goes to, by its name. */
  backTo?: string;
  data: BatchViewData;
  projectName?: string;
  lists?: ProjectLists;
  listsLoading?: boolean;
  /** The tickets ticked for "Create selected". */
  selected: ReadonlySet<string>;
  open?: PickerId;
  adding?: 'label';
  /** The per-ticket picker that is open: "<ticket id>:<labels|components|epic>"; and the ticket whose new label is being typed. */
  rowOpen?: string;
  rowAdding?: string;
  busy?: string;
  message?: string;
  filled?: FilledFromChat;
  /** A ticket followed on its own (uncollapsed), instead of the whole batch. */
  ticket?: string;
  /** S4 M0b item 4: the Create view's template sections for that ticket (a Story or Task); a Defect keeps its own fields. */
  template?: string;
  /** The row the person opened (one at a time: it holds the Create view's template, whose fields are named once on the page). */
  expanded?: string;
  /** The question the card asks (the person picked it in What's left); else the first one left. */
  asking?: string;
  /** What runs now: Create (the header's button says "Creating…") or Standardise. */
  running?: 'create' | 'standardise';
}

/** Dev's buttons; `runs`: what a button that runs a while says while it does (it turns at the click, `data-busy`), `busy`: it runs now (spinning, off). */
const act = (label: string, op: string, o: { id?: string; from?: string; cls?: string; off?: string; icon?: string; runs?: string; busy?: boolean; title?: string } = {}): string =>
  btn(o.busy && o.runs ? o.runs : label, {
    act: 'po-batch',
    data: op,
    ...(o.id !== undefined ? { id: o.id } : {}),
    ...(o.cls ? { cls: o.cls } : {}),
    ...(o.busy ? { off: o.off ?? 'It is running now.', icon: SPIN } : o.off ? { off: o.off } : {}),
    ...(!o.busy && o.icon ? { icon: o.icon } : {}),
    extra: `${o.from ? ` data-from="${esc(o.from)}"` : ''}${o.title && !o.off && !o.busy ? ` title="${esc(o.title)}"` : ''}${o.busy ? ' aria-busy="true"' : o.runs ? ` data-busy="${esc(o.runs)}"` : ''}`,
  });

/** A compact question card (Dev's decision card, the in-page question's blue): who asks, the question, one line, the answers. */
function card(label: string, question: string, body: string, actions: string, attrs = ''): string {
  return `<section class="decision tone-blue dcompact"${attrs}><p class="dl"><i class="dot tone-blue" aria-hidden="true"></i><span class="lbl tl">${esc(label)}</span></p><p class="dq">${esc(question)}</p>${body}<p class="row-actions">${actions}</p></section>`;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const typeOf = (t: TicketDraft): string => t.issueType ?? 'Story';

/** The buttons of a refused ticket: when Jira's refusal names a field, "Create without <field>" leads (a plain Retry would fail the same way). */
function retryButtons(t: TicketDraft, size: string): string {
  const f = fieldNamedIn(t.refused);
  const sz = size ? ` ${size}` : '';
  return `${f ? act(`Create without ${f}`, 'create-one-without', { id: `${t.id}:${f}`, cls: `primary${sz}` }) : ''}${act('Try again', 'create-one', { id: t.id, cls: f ? `ghost${sz}` : `primary${sz}` })}`;
}

/** What a ticket's row says about its state: the pill, its tone, and a note after the title. */
export function rowState(t: TicketDraft, typeAsked: boolean): { word: string; tone: string; note: string; pickable: boolean } {
  if (t.status === 'created') return { word: 'Created', tone: 'green', note: t.createdKey ?? '', pickable: false };
  if (t.status === 'creating') return { word: 'Creating', tone: 'blue', note: '', pickable: false };
  if (t.batch?.dropped) return { word: 'Dropped', tone: 'grey', note: 'Not created', pickable: false };
  if (t.batch?.mergedInto) return { word: 'Duplicate', tone: 'blue', note: `Merged into ${t.batch.mergedInto}`, pickable: false };
  if (t.refused) return { word: 'Refused', tone: 'red', note: `Jira refused: ${t.refused}`, pickable: true };
  const gaps = batchGaps(t).filter((g) => g.required);
  if (!typeAsked) return { word: 'Gap', tone: 'yellow', note: 'Type not chosen yet', pickable: false };
  if (gaps.length) {
    const first = gaps[0]!;
    return { word: 'Gap', tone: 'yellow', note: first.id === 'maybe' ? `${first.label} · default: new ${typeOf(t).toLowerCase()}` : `Needs ${gaps.map((g) => g.label).join(', ')}`, pickable: false };
  }
  return { word: 'Ready', tone: 'green', note: '', pickable: true };
}

// ---------------------------------------------------------------------------------------------------------------------- header

function renderBar(stage: number): string {
  return `<ol class="bar" aria-label="Batch">${BATCH_STEPS.map((l, n) => `<li class="stage ${n < stage ? 'done' : n === stage ? 'current' : ''}"><i aria-hidden="true"></i><span>${esc(l)}</span></li>`).join('')}</ol>`;
}

const groupWord = (g: GapGroup): string => (g.id === 'type' ? 'the type' : g.id === 'maybe' ? `a possible duplicate for ${plural(g.ids.length, 'ticket')}` : `${g.label} for ${plural(g.ids.length, 'ticket')}`);

/** What blocks a Create, in words (the header button's tooltip, the panel's status). */
const leftOf = (s: BatchViewState): GapGroup[] => (s.data.open ? s.data.groups.filter((g) => g.required) : []);

/**
 * The header's primary, like the single page's Create ticket: Create tickets (N), N the ticked ones when some are ticked (the rest stay drafts), else
 * every ready one; off with what is left as its reason until one is ready; "Creating…" while Jira answers. The same `createBatch` act and consent as before.
 */
function createButton(s: BatchViewState): string {
  const { counts, open } = s.data;
  if (!open) return '';
  const n = s.selected.size;
  const left = leftOf(s);
  const off = counts.ready === 0 ? (left.length ? `Left before you can create: ${left.map(groupWord).join(', ')}.` : 'No ticket is ready.') : undefined;
  const leads = !questionShown(s);
  return act(`Create tickets (${n || counts.ready})`, n ? 'create-selected' : 'create-all', {
    cls: leads ? 'primary' : '',
    runs: 'Creating…',
    busy: s.running === 'create',
    title: n ? `Creates the ${plural(n, 'ticked ticket')}; the rest stay drafts.` : `Creates every ready ticket (${counts.ready}). Tick some to create only those.`,
    ...(off ? { off } : {}),
  });
}

/** What Create writes, in one line under the buttons (the single page's line, not a card of its own). */
function readyLine(s: BatchViewState): string {
  const { record, counts, items, open } = s.data;
  if (!open || counts.ready === 0) return '';
  const byType = new Map<string, number>();
  for (const t of items) if (rowState(t, true).word === 'Ready') byType.set(typeOf(t), (byType.get(typeOf(t)) ?? 0) + 1);
  const what = [...byType.entries()].map(([k, n]) => plural(n, k.toLowerCase(), k === 'Story' ? 'stories' : undefined)).join(', ');
  return `<p class="startnote est" role="status">Ready to create ${esc(what)} in ${esc(record.project)}: they go to the backlog, not to a sprint. One write at a time, in order. A refused ticket is not retried by itself: you decide. A batch holds at most 25. Nothing is written to Jira before the click.</p>`;
}

function renderHeader(s: BatchViewState): string {
  const { record, counts } = s.data;
  const place = `${record.project}${s.projectName ? ` · ${s.projectName}` : ''} · ${plural(counts.lines, 'ticket')} · ${record.label}${record.from ? ` from ${record.from}` : ''}`;
  return [
    crumbOf(s, record.id),
    '<section class="card fcard">',
    `<div class="fhead"><div class="fhl"><p class="fk"><span class="proj lg">${esc(badgeOf(record.project))}</span><span class="mono key">${esc(record.id)}</span><span class="lbl">${esc(place)}</span></p><div class="ftrow"><h2 class="ft">Batch · ${esc(record.label)}</h2>${record.issueType ? typeChip(record.issueType) : ''}</div></div>`,
    `<div class="fbtns">${createButton(s)}${act('Open in chat', 'chat')}${act('Save', 'save', { cls: 'ghost' })}${act('Discard batch', 'discard', { cls: 'ghost' })}</div></div>`,
    readyLine(s),
    renderBar(s.data.stage),
    '</section>',
  ].join('');
}

// ---------------------------------------------------------------------------------------------------------------------- the question card

const ticketLine = (t: TicketDraft): string => `<label class="u-row note2"><input type="checkbox" data-pick="%G%" value="${esc(t.id)}" checked aria-label="${esc(t.id)}"><span class="mono">${esc(t.id)}</span><span class="u-grow">${esc(t.title || t.what)}</span></label>`;

/** The question asked now: the one the person picked in What's left, else the first one left. */
const askingOf = (s: BatchViewState): GapGroup | undefined => {
  const left = leftOf(s);
  return left.find((g) => g.id === s.asking) ?? left[0];
};
const questionShown = (s: BatchViewState): boolean => !!askingOf(s) || !!s.data.items.find((x) => x.refused && x.status !== 'created');

/** ONE grouped question, compact: the question (its grammar follows the count), one line, the tickets it applies to, the answer box, the answers. */
function groupCard(s: BatchViewState, g: GapGroup): string {
  const items = s.data.items.filter((t) => g.ids.includes(t.id));
  const n = g.ids.length;
  // the type is ONE answer for the whole batch (a single ticket changes in its row), so it has no list; every other question lists the tickets it applies to
  const list = g.id === 'type' ? '' : `<span class="lbl">Applies to ${n} item${n === 1 ? '' : 's'} · untick the ones it does not fit</span><div class="u-col6">${items.map((t) => ticketLine(t).replace('%G%', esc(g.id))).join('')}</div>`;
  const box = g.id === 'type' || g.id === 'maybe' ? '' : textbox(`gap-${g.id}`, '', g.label, g.id === 'why' || g.id === 'steps' || g.id === 'expected' ? 56 : 30, `${g.label}, in your own words`);
  const maybe = items.map((t) => t.batch?.maybe).find(Boolean);
  const actions =
    g.id === 'type'
      ? `${ISSUE_TYPES.map((x) => act(x, 'type', { id: x })).join('')}${act('Open in chat', 'chat', { cls: 'ghost' })}`
      : g.id === 'maybe'
        ? `${act('Create a new ticket', 'maybe', { id: 'new', cls: 'primary' })}${act('Leave this line out', 'maybe', { id: 'skip' })}${act('Open in chat', 'chat', { cls: 'ghost' })}`
        : `${act('Apply to the ticked', 'answer', { id: g.id, from: `gap-${g.id}`, cls: 'primary' })}${act('Open in chat', 'chat', { cls: 'ghost' })}`;
  const line =
    g.id === 'type'
      ? `One answer for ${n === 1 ? 'the ticket' : `all ${n}`}: each follows its type, and you can change one ticket in its row. Nothing is written to Jira.`
      : g.id === 'maybe'
        ? `${maybe ? `${maybe.key}${maybe.summary ? ` (${maybe.summary})` : ''} was found by a read-only search of the project. ` : ''}J.O.B.S never links, closes or marks anything as a duplicate by itself: the default is a new ticket.`
        : 'Asked once: your words go into each ticked ticket. Nothing is written to Jira.';
  // the question's grammar follows the count; how it is answered is the line under it
  const question =
    g.id === 'type' ? (n === 1 ? 'What type is this ticket?' : `What type are these ${n} tickets?`) : g.id === 'why' ? (n === 1 ? 'Why is this ticket needed?' : `Why are these ${n} tickets needed?`) : g.id === 'title' || g.id === 'maybe' ? g.question : `${g.label}?${g.required ? '' : ' (optional)'}`;
  return card(`Needs you · ${g.label}`, question, `<p class="note2">${esc(line)}</p>${list}${box}`, actions, ' data-po-gap="batch-ask" tabindex="-1"');
}

/** A refused ticket keeps its recovery where the reason is said: Create without <field> leads when Jira named one, then Try again. */
function refusedCard(s: BatchViewState): string | undefined {
  const t = s.data.items.find((x) => x.refused && x.status !== 'created');
  if (!t) return undefined;
  const more = s.data.counts.refused - 1;
  return card(
    `Needs you · Jira refused ${plural(s.data.counts.refused, 'ticket')}`,
    `Retry “${t.title}”?`,
    `<p class="caution tone-red" role="status">Jira refused: ${esc(t.refused ?? '')}</p><p class="note2">${esc(`${s.data.counts.created ? `${plural(s.data.counts.created, 'ticket')} ${s.data.counts.created === 1 ? 'is' : 'are'} in the backlog. ` : ''}It is still a draft, with no Jira key yet.${more > 0 ? ` ${plural(more, 'other')} refused too.` : ''}${fieldNamedIn(t.refused) ? ` Create without ${fieldNamedIn(t.refused)} leaves that field off and puts its text in the description, so nothing is lost.` : ''}`)}</p>`,
    `${retryButtons(t, '')}${act('Open in chat', 'chat', { cls: 'ghost' })}`,
    ' data-po-gap="batch-ask" tabindex="-1"',
  );
}

function closedCard(s: BatchViewState): string {
  const c = s.data.counts;
  return card('Batch closed', 'Every ticket is created, dropped or merged.', `<p class="note2">${esc(`${plural(c.created, 'ticket')} created${c.dropped ? `, ${c.dropped} dropped` : ''}${c.duplicate ? `, ${c.duplicate} merged` : ''}. The batch leaves the tracker with its last draft.`)}</p>`, act('Open in chat', 'chat', { cls: 'ghost' }));
}

function renderCard(s: BatchViewState): string {
  if (!s.data.open) return closedCard(s);
  const g = askingOf(s);
  if (g) return groupCard(s, g);
  return refusedCard(s) ?? '';
}

// ---------------------------------------------------------------------------------------------------------------------- What's left

const GROUP_WHY: Readonly<Record<string, string>> = {
  type: 'Each ticket follows its type: Story, Defect or Task.',
  why: 'Why it is needed, in your words: the team plans by it.',
  title: 'A short title without special characters: it names the branch.',
  maybe: 'It may already be in Jira: create it anyway, or leave it out.',
};

/**
 * "What's left" for a batch: the single page's focus panel. One status line, Standardise (optional, the model's) as its action, a row per question
 * left (what it is, how many tickets it blocks, ONE action: Answer, which puts it on the card; its name jumps to the card), a row per refused ticket (its
 * fix), then "Shared by all N" with the same pickers.
 */
function renderPanel(s: BatchViewState): string {
  const { record, counts, open, calls } = s.data;
  const left = leftOf(s);
  const asking = askingOf(s);
  const refused = s.data.items.filter((t) => t.refused && t.status !== 'created');
  const rows = [
    ...left.map((g) =>
      helpRow({
        title: g.id === 'type' ? 'Type' : g.label,
        why: `${GROUP_WHY[g.id] ?? `${g.label}: asked once for the tickets it fits.`} ${g.id === 'type' ? `For ${n2(g.ids.length)}.` : `Blocks ${n2(g.ids.length)}.`}`,
        tone: 'yellow',
        pill: { text: 'To fill', tone: 'grey' },
        action: g === asking ? '' : act('Answer', 'ask', { id: g.id }),
        attrs: ` data-help="${esc(g.id)}"`,
      }),
    ),
    ...refused.map((t) =>
      helpRow({ title: `${t.id} refused`, why: t.refused ?? '', tone: 'red', pill: { text: 'Fix', tone: 'yellow' }, action: fieldNamedIn(t.refused) ? act(`Create without ${fieldNamedIn(t.refused)}`, 'create-one-without', { id: `${t.id}:${fieldNamedIn(t.refused)}` }) : act('Try again', 'create-one', { id: t.id }), attrs: ` data-help="refused:${esc(t.id)}"` }),
    ),
  ].join('');
  const status = !open
    ? 'Every ticket is created, dropped or merged'
    : left.length
      ? `${plural(left.length, 'thing')} left before you can create${counts.ready ? ` (${counts.ready} ready now)` : ''}`
      : refused.length
        ? `Jira refused ${plural(refused.length, 'ticket')}: the card says why`
        : counts.ready
          ? `Ready to create ${plural(counts.ready, 'ticket')}`
          : 'Nothing is ready to create';
  const standardise = open && !record.standardised && counts.ready > 0 && calls > 0
    ? act('Standardise', 'standardise', { runs: 'Standardising…', busy: s.running === 'standardise', title: `Optional: up to ${plural(calls, 'model call')}, one per ticket and section, each seeing only its own ticket. It proposes a short title (and criteria); it never writes What or Why.`, ...(s.running && s.running !== 'standardise' ? { off: 'Wait: another action is running.' } : {}) })
    : '';
  return sidePanel({
    status,
    ok: open && !left.length && !refused.length && counts.ready > 0,
    ...(standardise ? { acts: standardise } : {}),
    ...(s.running === 'standardise' ? { busy: `Standardising: up to ${plural(calls, 'model call')}, each seeing only its own ticket.` } : {}),
    body: `${rows ? `<div class="phases">${rows}</div>` : ''}${open ? sharedBlock(s) : ''}`,
  });
}

const n2 = (n: number): string => plural(n, 'ticket');

// ---------------------------------------------------------------------------------------------------------------------- the tickets

/** The counts as one compact line of pills beside the title (not five tiles): each state that has any. */
function summary(s: BatchViewState): string {
  const c = s.data.counts;
  const parts: [number, string, string][] = [
    [c.ready, 'ready', 'green'],
    [c.gap, 'with a gap', 'yellow'],
    [c.duplicate, 'merged', 'blue'],
    [c.dropped, 'dropped', 'grey'],
    [c.created, 'created', 'green'],
    [c.refused, 'refused', 'red'],
  ];
  return `<p class="bsum" role="status">${parts.filter(([n]) => n > 0).map(([n, w, tone]) => `<span class="pill tone-${tone}">${n} ${esc(w)}</span>`).join('')}</p>`;
}

const dotOf = (tone: string): string => `<i class="dot tone-${tone}" aria-hidden="true"></i>`;

function inputField(label: string, value: string, key: string, tall = false): string {
  const ctl = tall ? `<textarea class="vtext" data-po-field="${esc(key)}" style="height: 70px; min-height: 0" aria-label="${esc(label)}" spellcheck="true">${esc(value)}</textarea>` : `<input class="pg-inp" data-po-field="${esc(key)}" value="${esc(value)}" aria-label="${esc(label)}" autocomplete="off" spellcheck="true">`;
  return `<div class="u-col6"><span class="lbl">${esc(label)}</span>${ctl}</div>`;
}

/** A picker of the shared card, rewired to one ticket: same markup and classes, its clicks carry the ticket id. */
const rowAct = (html: string, tid: string, op: string): string => html.replace(/data-act="po-draft" data-data="[a-z-]+" data-id="/g, `data-act="po-batch" data-data="${op}" data-id="${esc(tid)}:`);

/** Epic, Labels and Components for ONE ticket: the same dropdowns as Create and "Shared by all" (search, choose several, New ...), not text boxes. */
function rowPickers(t: TicketDraft, s: BatchViewState): string {
  const lists = s.lists;
  const own = t.classification;
  const none = '<span class="ph">Same as the batch</span>';
  const openId = (f: string): boolean => s.rowOpen === `${t.id}:${f}`;
  const epicLabel = own.epic ? `<span class="k mono small">${esc(own.epic.key)}</span>${own.epic.summary ? `<span class="pv">${esc(own.epic.summary)}</span>` : ''}` : '<span class="ph">Same as the batch</span>';
  const epics = lists ? rowAct(menu(`Epics in use in ${t.project}`, `${mi('Same as the batch', { op: 'pick-epic', id: '', on: !own.epic })}${lists.epics.map((e) => mi(e.summary, { op: 'pick-epic', id: e.key, key: e.key, on: own.epic?.key === e.key })).join('')}`, undefined, 'Search epics'), t.id, 'row-pick-epic') : '';
  const names = (all: readonly string[] | undefined, mine: readonly string[]): string[] => [...new Set([...(all ?? []), ...mine])];
  const labelsMenu = lists ? rowAct(menu(`Labels in use in ${t.project} · choose several`, `${mi('Same as the batch', { op: 'pick-labels', id: '', on: own.labels.length === 0 })}${names(lists.labels, own.labels).map((l) => mi(l, { op: 'pick-labels', id: l, on: own.labels.includes(l), tag: true })).join('')}`, { kind: 'label', label: 'New label...' }, 'Search labels'), t.id, 'row-pick-labels').replace(/data-act="po-batch" data-data="row-pick-labels" data-id="[^"]*:label"/, `data-act="po-batch" data-data="row-adding" data-id="${esc(t.id)}"`) : '';
  const compsMenu = lists ? rowAct(menu(`Components in use in ${t.project} · choose several`, `${mi('Same as the batch', { op: 'pick-components', id: '', on: own.components.length === 0 })}${names(lists.components, own.components).map((x) => mi(x, { op: 'pick-components', id: x, on: own.components.includes(x), tag: true })).join('')}`, undefined, 'Search components'), t.id, 'row-pick-components') : '';
  const rm = (name: string, kind: 'labels' | 'components'): string => removable(name, kind).replace('data-act="po-draft" data-data="pick-remove" data-id="', `data-act="po-batch" data-data="row-pick-remove" data-id="${esc(t.id)}:`);
  const trig = (f: 'epic' | 'labels' | 'components', inner: string, one?: string): string => rowAct(pick(f, inner, openId(f), one), t.id, 'row-pick-open');
  const adder = s.rowAdding === t.id ? `<div class="u-row u-wrap"><input class="pg-inp" data-po-field="rowlabel:${esc(t.id)}" placeholder="A new label (no spaces)" aria-label="New label" autocomplete="off" style="flex: 1 1 140px; width: auto">${act('Add label', 'row-new-label', { id: t.id, from: `rowlabel:${t.id}`, icon: ICON_PLUS })}</div>` : '';
  return [
    '<div class="u-g2">',
    field('Epic for this ticket', trig('epic', epicLabel, own.epic ? `${own.epic.key}${own.epic.summary ? ` ${own.epic.summary}` : ''}` : ''), openId('epic') ? epics : ''),
    field('Labels for this ticket', trig('labels', own.labels.length ? own.labels.map((l) => rm(l, 'labels')).join('') : none), openId('labels') ? labelsMenu : '', adder),
    field('Components for this ticket', trig('components', own.components.length ? own.components.map((l) => rm(l, 'components')).join('') : none), openId('components') ? compsMenu : ''),
    '</div>',
    '<p class="note2">Left as it is, a ticket takes what the whole batch shares.</p>',
  ].join('');
}

/** The expanded row / the followed ticket: the type's template, editable, with its own Create this one. */
export function ticketFields(t: TicketDraft, s: BatchViewState): string {
  const k = (f: string): string => `bf:${t.id}:${f}`;
  const type = typeOf(t);
  const titleCheck = t.title.trim() ? validateTitle(t.title) : undefined;
  const fields =
    type === 'Defect'
      ? [
          inputField('Summary', t.title, k('title')),
          ...DEFECT_FIELDS.map((f) => inputField(DEFECT_LABEL[f], t.defect?.[f] ?? '', k(f), f === 'steps' || f === 'expected')),
        ]
      : [inputField('Title', t.title, k('title')), inputField('Why', t.why, k('why'), true), inputField('What', t.what, k('what-ro'))];
  const rs = rowState(t, true);
  // Every type opens into the single page's sections (a Defect: its own); the plain fields only without a template
  const useTemplate = !!s.template && (s.ticket === t.id || s.expanded === t.id);
  const mine = t.batch?.fromChat ?? [];
  // The type of one ticket is one segmented control (Dev's .segmode, like an edge case's state), the current one selected
  // No segment is selected until the person chose the type (the default is not a choice: the row says "Type not chosen yet" meanwhile)
  const chosen = typeChosen(t, s.data.record.issueType);
  const types = `<div class="u-row u-wrap"><span class="lbl">Type</span><span class="segmode segmark" role="group" aria-label="Type of ${esc(t.id)}${chosen ? '' : ': not chosen yet'}">${ISSUE_TYPES.map((x) => { const on = chosen && x === type; return `<button type="button"${on ? ' class="on"' : ''} aria-pressed="${on}" data-act="po-batch" data-data="row-type" data-id="${esc(`${t.id}:${x}`)}">${esc(x)}</button>`; }).join('')}</span></div>`;
  const override = rowPickers(t, s);
  const body = [
    useTemplate ? '' : titleCheck && !titleCheck.ok ? `<p class="caution tone-yellow" role="status">${esc(titleCheck.why)}</p>` : t.title.trim() ? `<p class="note2">Branch name: <span class="mono">${esc(slugOf(t.title))}</span></p>` : '',
    types,
    useTemplate ? s.template! : `<div class="u-g2">${fields.map((f, n) => (type !== 'Defect' && n === 2 ? f.replace(/<input class="pg-inp"/, '<input class="pg-inp" readonly') : f)).join('')}</div>`,
    useTemplate ? '' : override,
    t.batch?.maybe && !t.batch.maybe.choice ? `<div class="u-row"><span class="chip tone-yellow">Maybe ${esc(t.batch.maybe.key)}</span><span class="muted small">${esc(t.batch.maybe.summary ?? '')}</span>${act('New ticket', 'maybe-one', { id: `${t.id}:new` })}${act('Leave out', 'maybe-one', { id: `${t.id}:skip`, cls: 'ghost' })}</div>` : '',
    `<div class="u-row">${rs.pickable && !t.refused ? act('Create this one', 'create-one', { id: t.id, cls: s.ticket === t.id ? 'primary' : '', runs: 'Creating…' }) : rs.pickable ? retryButtons(t, '') : ''}${act('Open in chat', 'chat-one', { id: t.id, cls: 'ghost' })}${t.status === 'created' || t.batch?.mergedInto ? '' : t.batch?.dropped ? act('Take it back', 'restore', { id: t.id, cls: 'ghost' }) : act('Drop it', 'drop', { id: t.id, cls: 'ghost' })}<span class="u-grow"></span>${mine.length ? chipTone(`${mine.map((m) => DEFECT_LABEL[m as keyof typeof DEFECT_LABEL] ?? (m === 'why' ? 'Why' : m)).join(' and ')} filled from chat`, 'blue') : ''}</div>`,
  ].join('');
  return `<div class="u-pad u-col12">${body}</div>`;
}

/**
 * A ticket's row: Dev's selectable row (its checkbox, selected rows tinted), its number, title, type and state. one row is open at a time, and it is
 * the person's (their click is sent, the host keeps it across redraws): it holds the single page's sections for that ticket.
 */
function draftRow(t: TicketDraft, s: BatchViewState): string {
  const rs = rowState(t, typeChosen(t, s.data.record.issueType));
  const on = s.selected.has(t.id);
  const open = s.expanded === t.id;
  const cb = `<input type="checkbox" data-act="po-batch" data-data="tick" data-id="${esc(t.id)}" aria-label="Select ${esc(t.id)}"${on ? ' checked' : ''}${rs.pickable ? '' : ` disabled title="${esc(rs.word === 'Gap' ? 'Answer its question first' : 'Not created')}"`}>`;
  // The type is plain text (shown once chosen), the state Dev's status pill; a Gap is a real
  // button: it puts the ticket's first question on the card
  const chosen = typeChosen(t, s.data.record.issueType);
  const type = chosen && !t.batch?.mergedInto && !t.batch?.dropped ? `<span class="rtype">${esc(typeOf(t))}</span>` : '';
  const gap = rs.word === 'Gap' ? (chosen ? batchGaps(t).find((g) => g.required)?.id : 'type') : undefined;
  const state = gap
    ? `<button type="button" class="pill pillbtn tone-${rs.tone}" data-act="po-batch" data-data="ask" data-id="${esc(gap)}" data-po-goto="batch-ask" title="${esc(`Answer what it lacks: ${rs.note || 'its question'}`)}">${esc(rs.word)}</button>`
    : `<span class="pill tone-${rs.tone}">${esc(rs.word)}</span>`;
  const summ = `${cb}${dotOf(rs.tone)}<span class="gt mono">${esc(t.id)}</span><span class="gs" title="${esc(t.title || t.what)}">${esc(t.title || t.what)}${rs.note ? ` <span class="muted">· ${esc(rs.note)}</span>` : ''}</span>${type}${state}`;
  return `<details class="tgroup brow${on ? ' sel' : ''}" data-key="po-brow-${esc(t.id)}" data-brow${open ? ' open' : ''}><summary>${SUMMARY_CHEV}${summ}</summary>${open ? ticketFields(t, s) : ''}</details>`;
}

function createdRows(s: BatchViewState): string {
  const made = s.data.items.filter((t) => t.status === 'created');
  if (!made.length) return '';
  return `<span class="lbl">Created (${made.length})</span><ul class="rows">${made.map((t) => `<li class="tone-green"><span class="tm mono" style="width: 78px">${esc(t.id)}</span><span class="rt">${esc(t.title)}</span><span class="mono">${esc(t.createdKey ?? '')}</span><span class="pill tone-green">Created</span></li>`).join('')}</ul>`;
}

/** The tickets: a title and the compact summary, the selection line (Select all ready, N selected), the rows, then what is created. */
function draftsCard(s: BatchViewState): string {
  const { items, counts, record } = s.data;
  const drafts = items.filter((t) => t.status !== 'created');
  const pickable = drafts.filter((t) => rowState(t, typeChosen(t, record.issueType)).pickable && !t.refused);
  const all = pickable.length > 0 && pickable.every((t) => s.selected.has(t.id));
  return [
    '<section class="card bdrafts">',
    `<div class="u-row u-wrap"><p class="ctitle">${counts.created ? 'Still drafts' : 'Drafts'} · ${counts.created ? `${drafts.length} of ` : ''}${plural(counts.lines, 'line')}</p>${summary(s)}</div>`,
    `<div class="u-row bsel"><label class="u-row note2"><input type="checkbox" data-act="po-batch" data-data="tick-all" aria-label="Select all ready"${all ? ' checked' : ''}${pickable.length ? '' : ' disabled'}> Select all ready (${pickable.length})</label><span class="u-grow"></span><span class="muted small" role="status">${s.selected.size} selected</span></div>`,
    drafts.map((t) => draftRow(t, s)).join(''),
    createdRows(s),
    '</section>',
  ].join('');
}

// ---------------------------------------------------------------------------------------------------------------------- shared by all

/** Create's picker markup with the batch's act: the batch's own clicks never reach the open row's template (whose pickers are `po-draft`). */
const asBatch = (html: string): string => html.replace(/data-act="po-draft"/g, 'data-act="po-batch"');

/** "Shared by all N", in the What's left panel: Epic, Labels and Components picked once for every ticket (a ticket's own Details win). */
function sharedBlock(s: BatchViewState): string {
  const { record, items } = s.data;
  const sh = record.shared;
  const lists = s.lists;
  const live = items.filter((t) => t.status !== 'created' && !t.batch?.dropped && !t.batch?.mergedInto).length;
  const none = '<span class="ph">None</span>';
  const epicLabel = sh.epic ? `<span class="k mono small">${esc(sh.epic.key)}</span>${sh.epic.summary ? `<span class="pv">${esc(sh.epic.summary)}</span>` : ''}` : none;
  const epics = lists ? menu(`Epics in use in ${record.project}`, `${mi('None', { op: 'pick-epic', id: '', on: !sh.epic })}${lists.epics.map((e) => mi(e.summary, { op: 'pick-epic', id: e.key, key: e.key, on: sh.epic?.key === e.key })).join('')}`, undefined, 'Search epics') : '';
  const labelNames = [...new Set([...(lists?.labels ?? []), ...sh.labels])];
  const labels = lists ? menu(`Labels in use in ${record.project} · choose several`, `${mi('None', { op: 'pick-labels', id: '', on: sh.labels.length === 0 })}${labelNames.map((l) => mi(l, { op: 'pick-labels', id: l, on: sh.labels.includes(l), tag: true })).join('')}`, { kind: 'label', label: 'New label...' }, 'Search labels') : '';
  const compNames = [...new Set([...(lists?.components ?? []), ...sh.components])];
  const comps = lists ? menu(`Components in use in ${record.project} · choose several`, `${mi('None', { op: 'pick-components', id: '', on: sh.components.length === 0 })}${compNames.map((x) => mi(x, { op: 'pick-components', id: x, on: sh.components.includes(x), tag: true })).join('')}`, undefined, 'Search components') : '';
  const adder =
    s.adding === 'label'
      ? `<div class="u-row u-wrap"><input class="pg-inp" data-po-field="batch-new-label" placeholder="A new label (no spaces)" aria-label="New label" autocomplete="off" style="flex: 1 1 140px; width: auto">${act('Add label', 'new-label', { from: 'batch-new-label', icon: ICON_PLUS })}</div>`
      : '';
  const batchLabel = `batch-${/(\d+)/.exec(record.id)?.[1] ?? ''}`;
  return asBatch(
    [
      '<div class="bshared">',
      `<div class="u-row"><p class="ctitle">Shared by all ${live}</p><span class="u-grow"></span><span class="chip">${esc(record.project)}</span></div>`,
      s.listsLoading && !lists ? busyLine("Reading this project's epics, labels and components") : '',
      ...(lists?.problems ?? []).map((p) => `<p class="caution tone-yellow" role="status">${esc(p)}</p>`),
      field('Epic', pick('epic', epicLabel, s.open === 'epic', sh.epic ? `${sh.epic.key}${sh.epic.summary ? ` ${sh.epic.summary}` : ''}` : ''), s.open === 'epic' ? epics : ''),
      field('Labels', pick('labels', `${sh.labels.map((l) => removable(l, 'labels')).join('') || none}`, s.open === 'labels'), s.open === 'labels' ? labels : '', adder),
      field('Components', pick('components', sh.components.length ? sh.components.map((l) => removable(l, 'components')).join('') : none, s.open === 'components'), s.open === 'components' ? comps : ''),
      `<p class="note2">Picked once for every ticket; a ticket's own Details win. The label ${esc(batchLabel)} is added to every ticket.</p>`,
      '</div>',
    ].join(''),
  );
}

// ---------------------------------------------------------------------------------------------------------------------- the views

const crumbOf = (s: BatchViewState, here: string): string =>
  poCrumb({ back: { label: s.backTo ?? 'Overview' }, ...(s.ticket ? { trail: [{ label: s.data.record.id, act: 'po-batch', data: 'whole' }] } : {}), here, ...(s.filled ? { right: filledTag(s.filled) } : {}) });

/** The whole batch: the header first, then What's left beside the question card and the tickets. */
export function renderBatch(s: BatchViewState): string {
  return [
    `<div class="focus" data-view="batch" data-id="${esc(s.data.record.id)}">`,
    renderHeader(s),
    s.busy ? busyLine(s.busy) : '',
    s.message ? `<p class="msg" role="status">${esc(s.message)}</p>` : '',
    withPanel(renderPanel(s), `${renderCard(s)}${draftsCard(s)}`),
    '</div>',
  ].join('');
}

/** One ticket of a batch, followed on its own: uncollapsed, with its own decision. */
export function renderBatchTicket(s: BatchViewState): string {
  const t = s.data.items.find((x) => x.id === s.ticket);
  if (!t) return renderBatch({ ...s, ticket: undefined });
  const { record } = s.data;
  const rs = rowState(t, typeChosen(t, record.issueType));
  const line = (t.batch?.order ?? 0) + 1;
  const chips = [`<span class="pill tone-${rs.tone}">${esc(rs.word === 'Ready' ? 'Drafting' : rs.word)}</span>`, chipTone(typeOf(t)), chipTone(record.id), ...(t.classification.labels.length ? t.classification.labels : record.shared.labels).map((l) => `<span class="lab t1">${esc(l)}</span>`)];
  const head = `<section class="card fcard"><div class="fhead"><div class="fhl"><p class="fk"><span class="proj lg">${esc(badgeOf(t.project))}</span><span class="mono key">${esc(t.id)}</span><span class="lbl">${esc(`${t.project} · in ${record.id} · line ${line} of ${record.label}`)}</span></p><h2 class="ft">${esc(t.title || t.what)}</h2><p class="chips u-row u-wrap">${chips.join('')}</p></div></div><ol class="bar" aria-label="Lifecycle">${LIFECYCLE_STAGES.map((l, n) => `<li class="stage ${t.status === 'created' ? 'done' : n === 0 ? 'current' : ''}"><i aria-hidden="true"></i><span>${esc(l)}</span></li>`).join('')}</ol></section>`;
  const card =
    t.status === 'created'
      ? decision('blue', 'Created', `${t.id} is ${t.createdKey ?? 'created'}.`, impact(`It is in ${t.project}'s backlog with the label batch-${/(\d+)/.exec(record.id)?.[1] ?? ''}.`), act('Open in chat', 'chat-one', { id: t.id, cls: 'ghost' }), '')
      : rs.pickable
        ? decision(
            'blue',
            t.refused ? 'Needs you · Retry this one?' : 'Needs you · Create this one?',
            `${t.refused ? 'Retry' : 'Create'} “${t.title}” on its own?`,
            `${impact(`It appears in ${t.project}'s backlog now, ahead of the others. The rest of ${record.id} stays as drafts.`)}<p class="dsub"><span class="pill tone-green">Goes to the backlog</span></p>`,
            `${t.refused ? retryButtons(t, '') : act('Create this one', 'create-one', { id: t.id, cls: 'primary' })}${act(`Create selected (${s.selected.size})`, 'create-selected', s.selected.size === 0 ? { off: 'Tick tickets in the batch first.' } : {})}${act('Open in chat', 'chat-one', { id: t.id, cls: 'ghost' })}`,
            hint('It has no Jira key yet, so there is no Open in Jira. Open in chat: the chat has everything so far.'),
          )
        : decision('yellow', `Needs you · ${rs.word}`, rs.note || `${t.id} is ${rs.word.toLowerCase()}.`, impact('Answer what it lacks below, or in the batch (one answer can fit several tickets).'), act('Open in chat', 'chat-one', { id: t.id, cls: 'ghost' }), '');
  return [`<div class="focus" data-view="batch-ticket" data-id="${esc(t.id)}">`, crumbOf(s, t.id), head, s.busy ? busyLine(s.busy) : '', s.message ? `<p class="msg" role="status">${esc(s.message)}</p>` : '', card, `<section class="card">${ticketFields(t, s)}</section>`, '</div>'].join('');
}

export { ICON_BACK };

// ---------------------------------------------------------------------------------------------------------------------- the source: a new batch

export interface BatchSourceState {
  projects: readonly string[];
  project: string;
  label: string;
  from?: string;
  /** What the person pasted (kept across a redraw), and what Draft read it as: one ticket or several, the rule's words, and whether the model decided. */
  text?: string;
  deciding?: boolean;
  decided?: { kind: ShapeKind; items: number; why: string; byModel: boolean };
  message?: string;
  busy?: string;
  /** Where Back goes. */
  backTo?: string;
}

/**
 * New ticket's source step. ONE button, Draft. J.O.B.S reads the text (`shape.ts`: a list of different things is several tickets, one topic, however long, is one) and says
 * what it will make in a compact decision card, with the other way one click away: "This looks like 3 tickets · Keep as one", "This looks like one ticket ·
 * Split into tickets". The split rules are the batch's (one per line or list item, at most 25, a repeated line merged into the first); nothing is drafted
 * before that click, and nothing is written to Jira. The header is the creation page's (Back, the place, the title; Cancel top right).
 */
export function renderBatchSource(s: BatchSourceState): string {
  const chips = s.projects.length > 1 ? `<div class="u-row u-wrap"><span class="lbl">Project</span><span class="segmode" role="group" aria-label="Project">${s.projects.map((p) => `<button type="button"${p === s.project ? ' class="on"' : ''} aria-pressed="${p === s.project}" data-act="po-batch" data-data="src-project" data-id="${esc(p)}">${esc(p)}</button>`).join('')}</span></div>` : `<p class="note2">Project: <b>${esc(s.project)}</b></p>`;
  const d = s.decided;
  const draftBtn = act('Draft', 'src-draft', { from: 'batch-source', cls: d ? '' : 'primary', runs: 'Reading it…', busy: s.deciding === true, title: 'J.O.B.S reads it: a list of different things becomes one ticket per item, one topic becomes one ticket' });
  const decision = d
    ? card(
        `J.O.B.S reads it${d.byModel ? ' · with the model' : ''}`,
        d.kind === 'many' ? `This looks like ${plural(d.items, 'ticket')}` : 'This looks like one ticket',
        `<p class="note2">${esc(d.why)} ${d.kind === 'many' ? 'One ticket per line or list item, at most 25; a repeated line is merged into the first.' : 'Your text becomes its What, in your words.'} Nothing is written to Jira.</p>`,
        d.kind === 'many'
          ? `${act(`Draft ${plural(d.items, 'ticket')}`, 'src-start', { from: 'batch-source', cls: 'primary', runs: 'Drafting…' })}${act('Keep as one', 'src-single', { from: 'batch-source', runs: 'Drafting…' })}`
          : `${act('Draft it', 'src-single', { from: 'batch-source', cls: 'primary', runs: 'Drafting…' })}${d.items > 1 ? act(`Split into tickets (${d.items})`, 'src-start', { from: 'batch-source', runs: 'Drafting…' }) : ''}`,
        ' data-src-decision',
      )
    : '';
  return [
    '<div class="focus" data-view="batch-source">',
    poCrumb({ back: { label: s.backTo ?? 'Overview' }, here: 'New ticket' }),
    '<section class="card fcard">',
    `<div class="fhead"><div class="fhl"><p class="fk"><span class="proj lg">${esc(badgeOf(s.project))}</span><span class="lbl">${esc(s.project)} \u00b7 New ticket</span></p><h2 class="ft">New ticket</h2></div><div class="fbtns">${act('Cancel', 'src-cancel', { cls: 'ghost' })}</div></div>`,
    '</section>',
    s.busy ? busyLine(s.busy) : '',
    s.message ? `<p class="caution tone-yellow" role="status">${esc(s.message)}</p>` : '',
    '<section class="card u-col12 bsource">',
    '<p class="ctitle">What is it about?</p>',
    '<p class="note2">Write or paste one ticket\'s text, or a list. Draft makes one ticket of one topic, however long, and one ticket per line or list item of a list of different things (at most 25, a repeated line merged into the first). They are drafts on this machine until you create them.</p>',
    `<textarea class="vtext" data-grow data-po-field="batch-source" rows="1" style="min-height: 150px" aria-label="What the ticket is about, or a list of tickets" placeholder="One ticket's text, or a list: one ticket per line" spellcheck="true">${esc(s.text ?? '')}</textarea>`,
    `<div class="u-g2"><div class="u-col6"><span class="lbl">What is this list? (optional)</span><input class="pg-inp" data-po-field="bf:src:label" value="${esc(s.label)}" aria-label="What is this list" placeholder="QA report, sprint 14" autocomplete="off"></div>`,
    `<div class="u-col6"><span class="lbl">Who is it from? (optional)</span><input class="pg-inp" data-po-field="bf:src:from" value="${esc(s.from ?? '')}" aria-label="Who the list is from" placeholder="K. Johnson" autocomplete="off"></div></div>`,
    chips,
    `<p class="row-actions">${draftBtn}</p>`,
    decision,
    '</section>',
    '</div>',
  ].join('');
}
