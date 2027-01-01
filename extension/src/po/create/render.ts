// The Create view's HTML (a new ticket, one at a time). Pure strings, no `vscode`; every dynamic string goes through `esc`. Built from the frames
// `w-create-draft` and `w-create-review` (canvas-v23) with KIT classes only (design/2.3/KIT.md): the focus header with the Create bar, ONE decision card
// (Confirm the intent, then Ready to create), and the template as `.tgroup` sections that start open and collapse when complete, each with its own "Suggest".
//
// A sticky "What's left" strip on top (one chip per section that is empty or waits
// for the person's OK; a click or Enter jumps to that section's field), with Fill the gaps (the agent suggests every empty section) and Accept all; the sections
// in the order a person thinks (Title, What, Why, Acceptance criteria, Edge cases, Details), short questions as hints, and no word about where a value came from
// (no "Filled from chat", "Suggested" or "Inferred" tag: the draft keeps who wrote what, the page does not say it).
//
// The strip is the one list of what is left (the Definition of Ready folded into it:
// a line a section stands for is that section's chip, the rest one "Ready to develop?" line that opens) and holds the page's one primary action (Next gap,
// or Create in Jira; Create ticket is the header's); each section is one header line (name, question or value, Suggest, the To fill / Confirm / Done pill), Done closed on its value; the
// lists add inline; the boxes grow with their text; the issue type sits beside the title.
//
// The header with its clickable steps comes first, then
// What's left as the board's sidecar beside the sections. A section's open or closed is the person's (`sections`, kept by the view), never the redraw's.
//
// Where a drawn detail contradicts a decided rule the rule wins: the frame's title carries a typographic apostrophe, and a Title has no special characters.
//
// The page script (cockpit/render.ts) posts the clicks (`data-act="po-draft"`, `data-data` = what, `data-id` = which one, `data-from` = the field whose text goes with
// it) and the typing (`data-po-field`, autosaved); it answers `data-act="po-goto"` itself (scroll to `[data-po-gap]`, focus it) and moves the cursor to the strip's
// `data-po-next` gap when that changes.

import { busyLine } from '../../ui/busy.js';
import { esc, SUMMARY_CHEV } from '../../cockpit/focus.js';
import { poProgressOf, renderPoProgress } from '../cockpit/progressView.js';
import { badgeOf, btn, ICON_BACK, ICON_PLUS, renderFindings, renderResearch, renderSources } from '../cockpit/render.js';
import { checkRest, researchHeaderButton } from '../cockpit/readinessView.js';
import { typeChip } from '../boards/typeChip.js';
import { CREATE_STEPS, createStage, gapsOf, gapsToFill, intentReady, needsDevRefinement, PAGE_SECTIONS, pendingProposals, readyToCreate, SECTION_HINT, SECTION_LABEL, sectionComplete, slugOf, teamAsk, teamName, validateTitle, type GapKind, type SectionId, type TicketDraft, createStepsOf, DEFECT_REQUIRED, isDefectField, pageHint, pageLabel, pageSectionsOf, SEVERITIES, stepsOf, type DefectField, type PageId, DEFECT_LABEL, ISSUE_TYPES, workingOn } from './model.js';
import type { ProjectLists } from '../actions/types.js';
import type { PoResearchPatch, ReadinessView } from '../cockpit/types.js';
import { fieldNamedIn } from './refusal.js';
import { pickField, pickMenu, pickOption, pickTrigger, tagClass } from '../cockpit/picker.js';
import { checkRow, helpRow, sidePanel, SPIN, withPanel } from '../cockpit/sidePanel.js';
import { poCrumb } from '../cockpit/crumb.js';

export type PickerId = 'priority' | 'epic' | 'labels' | 'components' | 'team' | 'severity';


export interface CreateViewState {
  /** The page Back goes to, by its name. */
  backTo?: string;
  draft: TicketDraft;
  /** Jira's name of the project ("checkout"), when known. */
  projectName?: string;
  /** The project's lists; absent while they are being read. */
  lists?: ProjectLists;
  listsLoading?: boolean;
  /** The picker whose list is open. */
  open?: PickerId;
  /** The "New ..." box that is open under a picker. */
  adding?: 'epic' | 'label' | 'component';
  /** A line while an action runs, or the plain answer of the last one. */
  busy?: string;
  message?: string;
  /** finish: the Definition of Ready list and the live research of this draft. */
  readiness?: ReadinessView;
  research?: PoResearchPatch;
  /** Fill the gaps is running for this draft (the What's left panel's progress line). */
  filling?: boolean;
  /** The sections the person opened or closed (a click on its header, a jump, working in it); a section not in here follows its completeness. */
  sections?: Partial<Record<PageId, boolean>>;
  /** The action running now (its button spins and is off; one at a time). */
  running?: CreateRun;
  /** How the last action ended: a short note in place (a failure with its reason and Try again). Gone with the next click. */
  ended?: { op: CreateRun['op']; section?: SectionId; ok: boolean; text: string };
}

export interface CreateRun {
  op: 'propose' | 'fill' | 'accept-all' | 'create';
  section?: SectionId;
  /** Fill the gaps: how many sections it set out to fill. */
  total?: number;
}

export const chipTone = (text: string, tone?: string): string => `<span class="chip${tone ? ` tone-${tone}` : ''}">${esc(text)}</span>`;

export const ICON_X = '<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"></path></svg>';

/** One draft act of the page: `po-draft` with what to do and to which. */
/**
 * One draft act of the page: `po-draft` with what to do and to which. `runs` is what it says while it runs ("Suggesting…"): `busy` draws it so
 * (spinning and off), else the page turns it at the click (`data-busy`) so a second click cannot start a second call.
 */
const act = (label: string, op: string, o: { id?: string; from?: string; cls?: string; off?: string; icon?: string; aria?: string; gap?: string; runs?: string; busy?: boolean } = {}): string =>
  btn(o.busy && o.runs ? o.runs : label, {
    act: 'po-draft',
    data: op,
    ...(o.id !== undefined ? { id: o.id } : {}),
    ...(o.cls ? { cls: o.cls } : {}),
    ...(o.busy ? { off: o.off ?? 'It is running now.', icon: SPIN } : o.off ? { off: o.off } : {}),
    ...(!o.busy && o.icon ? { icon: o.icon } : {}),
    extra: `${o.from ? ` data-from="${esc(o.from)}"` : ''}${o.aria ? ` aria-label="${esc(o.aria)}"` : ''}${o.gap ? ` data-po-gap="${o.gap}"` : ''}${o.busy ? ' aria-busy="true"' : o.runs ? ` data-busy="${esc(o.runs)}"` : ''}`,
  });

// ---------------------------------------------------------------------------------------------------------------------- header

/**
 * The milestones. a step is a jump (Dev's clickable stage, `.stage.rw`): a section's step opens and focuses that section, Research its check in the
 * What's left panel while it is open, Create the header's Create ticket once the ticket is ready. The step being worked on now (a Suggest, Fill the gaps,
 * research, Create) runs (`.stage.running`): the page's own progress bar.
 */
function renderBar(s: CreateViewState, researched: boolean): string {
  const d = s.draft;
  const cur = createStage(d, researched);
  // A Defect's bar is its own sections (the page's), then Research and Create
  const page = pageSectionsOf(d);
  const steps = d.issueType === 'Defect' ? createStepsOf(d) : CREATE_STEPS;
  const target = (n: number): string | undefined => (n < page.length ? page[n] : n === page.length ? (researchOpen(s) ? 'check-research' : undefined) : readyToCreate(d) && !d.refused && d.status !== 'created' ? 'create' : undefined);
  const r = s.running;
  const runningAt = r?.op === 'create' || d.status === 'creating' ? steps.length - 1 : r?.op === 'propose' && r.section ? page.indexOf(r.section) : r?.op === 'fill' && d.working ? page.indexOf(workingOn(d)[0]!) : s.readiness?.research === 'running' ? page.length : -1;
  return `<ol class="bar" aria-label="Create">${steps.map((l, n) => {
    const to = target(n);
    const go = to ? ` rw" role="button" tabindex="0" data-act="po-goto" data-po-goto="${to}" title="${esc(`To ${l}`)}` : '';
    return `<li class="stage ${n < cur ? 'done' : n === cur ? 'current' : ''}${n === runningAt ? ' running' : ''}${go}"${n === cur ? ' aria-current="step"' : ''}><i aria-hidden="true"></i><span>${esc(l)}</span></li>`;
  }).join('')}</ol>`;
}

/** A draft has no tab strip: its research places are the same Research chip of the one Progress component, under the "Looking for" line. */
export function renderDraftPlaces(r: NonNullable<CreateViewState['research']>['research'] & object): string {
  const v = poProgressOf({ research: r } as never);
  // a draft has no tabs, so a chip click has nowhere to go: the chip is drawn inert (no act), not a button that sets a tab the page lacks
  return v ? renderPoProgress(v).replace(/ data-act="po-pstep" data-data="[^"]*"/g, ' disabled') : '';
}

/** "Title, Edge cases and Details". */
const listOf = (l: readonly string[]): string => (l.length <= 1 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l.at(-1)}`);

/** The research line of the Definition of Ready is open: its Run research is in the What's left panel, not twice in the header too. */
const researchOpen = (s: CreateViewState): boolean => s.readiness?.lines.some((l) => l.id === 'research' && l.state === 'open') === true;

/** What Create writes besides the title, in one line: the team, the epic, the labels, the components. */
function createBits(s: CreateViewState): string[] {
  const d = s.draft;
  const team = teamName(d, s.lists);
  return [
    team ? `Team: ${team}` : d.classification.team ? 'No team' : '',
    d.classification.epic ? `Epic ${d.classification.epic.key}` : '',
    d.classification.labels.length ? `labels ${d.classification.labels.join(' and ')}` : '',
    d.classification.components.length ? `component${d.classification.components.length === 1 ? '' : 's'} ${d.classification.components.join(' and ')}` : '',
  ].filter(Boolean);
}

/**
 * The Create ticket button: creates the Jira ticket from the whole draft (the `create` act and its consent), "Creating…" while it runs. 2.5.5 (the person:
 * "the create should sit on the What's left panel"): it is drawn in the What's left panel once the draft is ready, no longer in the header. A refusal
 * keeps its recovery (Create without … / Try again) on the card that says why.
 */
function createButton(s: CreateViewState): string {
  const d = s.draft;
  if (d.status === 'created' || d.batch) return '';
  const left = gapsOf(d).filter((g) => !g.optional).map((g) => pageLabel(g.section));
  const ask = teamAsk(d, s.lists);
  const busy = s.running?.op === 'create' || d.status === 'creating';
  const off = left.length ? `Left before you can create: ${left.join(', ')}.` : ask;
  // one primary on the page: the refusal card's fix leads while it is shown, and the intent card's Confirm while it can be pressed
  const leads = !d.refused && !cardLeads(d);
  // A draft opened with Edit on an existing ticket updates that ticket: the button says so.
  if (d.updates) return act(`Update ${d.updates}`, 'create', { cls: leads ? 'primary' : '', gap: 'create', runs: 'Updating…', busy, ...(off ? { off: off.replace('before you can create', 'before you can update') } : {}) });
  return act('Create ticket', 'create', { cls: leads ? 'primary' : '', gap: 'create', runs: 'Creating…', busy, ...(off ? { off } : {}) });
}

/** The header is the first thing on the page, Back and the ticket's place on its first line, then the title and the steps. */
function renderHeader(s: CreateViewState): string {
  const d = s.draft;
  // The page never says where a draft came from (an ITSM ticket, a Dev hand-over, ad-hoc work): the draft keeps it, the created ticket links it.
  const place = `${d.project}${s.projectName ? ` · ${s.projectName}` : ''} · New ticket`;
  const title = d.title.trim() || 'New ticket';
  const ready = readyToCreate(d) && !d.refused && d.status === 'drafting';
  // what Create writes, in one line under the buttons (Dev's note under its Start), not a card of its own
  const bits = createBits(s);
  const note = ready
    ? `<p class="startnote est" role="status">Ready to create “${esc(d.title)}” in ${esc(d.project)}. ${esc(endedSentence(d.what))} It goes to the backlog, not to a sprint.${needsDevRefinement(d) ? ' An edge case is marked inconclusive, so it gets the label refine-by-devs.' : ''}${bits.length ? ` ${esc(bits.join(', '))}.` : ''} Nothing is written to Jira before the click.</p>`
    : '';
  return [
    poCrumb({ back: { label: s.backTo ?? 'Overview' }, here: `New ticket · ${d.id}` }),
    '<section class="card fcard">',
    `<div class="fhead"><div class="fhl"><p class="fk"><span class="proj lg">${esc(badgeOf(d.project))}</span><span class="mono key">${esc(d.id)}</span><span class="lbl">${esc(place)}</span></p><div class="ftrow"><h2 class="ft">${esc(title)}</h2>${typeChip(d.issueType ?? 'Story')}</div></div>`,
    `<div class="fbtns">${act('Open in chat', 'chat')}${act('Save draft', 'save', { cls: 'ghost' })}${d.status === 'created' || d.batch ? '' : act('Discard draft', 'discard', { cls: 'ghost', ...(d.status === 'creating' ? { off: 'It is being created in Jira right now' } : {}) })}</div></div>`,
    note,
    renderBar(s, s.readiness?.lines.find((l) => l.id === 'research')?.state === 'ok'),
    s.research?.research ? renderResearch(s.research.research) + renderDraftPlaces(s.research.research) : '',
    '</section>',
  ].join('');
}

// ---------------------------------------------------------------------------------------------------------------------- the decision card

export const hint = (text: string): string => `<p class="note2">${esc(text)}</p>`;
export const hintAfter = (text: string): string => `<p class="note2">${ICON_BACK} ${esc(text)}</p>`;

export function decision(tone: 'yellow' | 'blue' | 'red', label: string, question: string, body: string, actions: string, after: string): string {
  return [
    `<section class="decision tone-${tone}">`,
    `<p class="dl"><i class="dot tone-${tone}" aria-hidden="true"></i><span class="lbl tl">${esc(label)}</span></p>`,
    `<p class="dq">${esc(question)}</p>`,
    body,
    `<p class="row-actions">${actions}</p>`,
    after,
    '</section>',
  ].join('');
}

/** A person's sentence cut for a line of its own: whitespace joined, at most `max` characters, and ended with exactly one full stop (none added after . ! or ?). */
export function endedSentence(text: string, max = 140): string {
  const t = text.trim().replace(/\s+/g, ' ');
  const cut = t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, '').replace(/[\s,;:.!?-]+$/, '')}...` : t;
  return /[.!?]$/.test(cut) ? cut : `${cut}.`;
}

export const impact = (text: string): string => `<span class="lbl">What this means</span><p class="note">${esc(text)}</p>`;


/** The intent card's Confirm can be pressed: it is the page's one primary then. */
const cardLeads = (d: TicketDraft): boolean => !intentReady(d) && !!d.what.trim() && (!!d.why.trim() || d.issueType === 'Defect');

/**
 * The decision card: Confirm the intent, or a refused Create with its way on. Ready needs no card any more: the header's Create ticket is the act
 * and the line under it says what is written.
 */
function renderCard(s: CreateViewState): string {
  const d = s.draft;
  if (!intentReady(d)) {
    const missing = !d.what.trim() ? 'What' : !d.why.trim() && d.issueType !== 'Defect' ? 'Why' : '';
    return decision(
      'yellow',
      'Needs you · Confirm the intent',
      'Is this what you mean?',
      impact(d.issueType === 'Defect' ? 'What is yours. Once you confirm it, the agent can suggest the rest from it.' : 'What and Why are yours. Once you confirm them, the agent can suggest everything else from them.'),
      `${act(d.issueType === 'Defect' ? 'Confirm what' : 'Confirm what and why', 'confirm', { cls: 'primary', ...(missing ? { off: `Write ${missing} first, in your own words.` } : {}) })}${act('Open in chat', 'chat', { cls: 'ghost' })}`,
      hint('Nothing is written to Jira.'),
    );
  }
  if (!d.refused || !readyToCreate(d)) return '';
  const ask = teamAsk(d, s.lists);
  const field = fieldNamedIn(d.refused);
  return decision(
    'red',
    'Jira refused it',
    'The ticket was not created',
    [`<p class="caution tone-red" role="status">${esc(d.refused)}</p>`, ask ? `<p class="caution tone-yellow" role="status">${esc(ask)}</p>` : ''].join(''),
    `${field ? act(`Create without ${field}`, 'create-without', { id: field, cls: 'primary', runs: 'Creating…', ...(ask ? { off: ask } : {}) }) : ''}${act('Try again', 'create', { cls: field ? '' : 'primary', runs: 'Creating…', busy: s.running?.op === 'create', ...(ask ? { off: ask } : {}) })}${act('Open in chat', 'chat', { cls: 'ghost' })}`,
    hint('Nothing was written to Jira.'),
  );
}

// ---------------------------------------------------------------------------------------------------------------------- the "What's left" panel

/** The one set of state words, on a section and on its row in the panel alike (Fix only for a title that is not valid). */
const GAP_STATE: Readonly<Record<GapKind, { text: string; tone: string }>> = { empty: { text: 'To fill', tone: 'grey' }, confirm: { text: 'Confirm', tone: 'yellow' }, fix: { text: 'Fix', tone: 'yellow' } };

/** Why Fill the gaps has nothing to do now, in the person's words. */
function fillOff(d: TicketDraft): string {
  if (!d.what.trim() && !d.why.trim()) return 'Write What or Why first: the agent suggests the rest from them.';
  if (!intentReady(d)) return 'Confirm What and Why first: the agent suggests the rest from them.';
  return 'Nothing is empty: what is left needs you.';
}

/** The Definition of Ready line a section already stands for (its row is that line: one list, not two). */
const LINE_SECTIONS: Readonly<Record<string, readonly SectionId[]>> = { intent: ['what', 'why'], testable: ['accs'], 'edge-cases': ['edgeCases'], classification: ['classification'] };

/**
 * The Definition of Ready folded into What's left. A line a section's row already shows is that row's detail; the others (research, blockers,
 * duplicates, a vague criterion) are listed under the rows, each with its way to close it. Nothing is listed twice.
 */
function checksOf(s: CreateViewState, gapped: ReadonlySet<PageId>): { tips: Map<PageId, string>; open: ReadinessView['lines'] } {
  const tips = new Map<PageId, string>();
  const open: ReadinessView['lines'] = [];
  for (const l of s.readiness?.lines ?? []) {
    if (l.state === 'ok') continue;
    const secs = (LINE_SECTIONS[l.id] ?? []).filter((x) => gapped.has(x));
    if (secs.length) for (const x of secs) tips.set(x, tips.has(x) ? `${tips.get(x)} ${l.detail}` : l.detail);
    else open.push(l);
  }
  return { tips, open };
}

/** Why each part matters, in one short line (the panel's second line). */
const SECTION_WHY: Readonly<Record<PageId, string>> = {
  where: 'Where in the product it happens.',
  steps: 'So a developer sees it happen too.',
  expected: 'What it should do instead.',
  actual: 'What it does now.',
  environment: 'The browser, device or version it happens on.',
  severity: 'How bad it is for the people it hits.',
  title: 'The name everyone sees on the board.',
  what: 'In your words: what should change.',
  why: 'In your words: why it matters.',
  accs: 'How the team will know it is done.',
  edgeCases: 'What could go wrong, settled before the work starts.',
  classification: 'Priority, epic and labels put it in the right place.',
};

/**
 * "What's left": the shared focus panel
 * (`sidePanel.ts`). One status line ("2 things left before you can create" / "Ready to create"); Fill the gaps and Accept all (Dev-size, one width); a row per
 * part still to do (what it is, why it matters, its pill, ONE action: Suggest, or Use this for a suggestion waiting; its name jumps there and opens it),
 * then the Definition of Ready's open checks (research: Run research, or skip it); what is done is not listed (its section shows it).
 * Once Title, What, Why and a priority are there, Create ticket leads the panel (its own first row, research beside it); what is left is optional
 * and still asked for. Otherwise the first action is the page's primary unless the intent card's Confirm can be pressed.
 */
export function renderWhatsLeft(s: CreateViewState): string {
  const d = s.draft;
  if (d.status === 'created') return '';
  const gaps = gapsOf(d);
  const { tips, open } = checksOf(s, new Set(gaps.map((g) => g.section)));
  const fill = gapsToFill(d);
  const pending = pendingProposals(d);
  const r = s.running;
  const busyAny = !!r;
  // Once Title, What, Why and a priority are there, Create ticket is the panel's lead, with research beside it; what is left is optional (a nudge)
  const ready = readyToCreate(d) && !d.refused && d.status === 'drafting';
  const required = gaps.filter((g) => !g.optional);
  let lead = !cardLeads(d) && !d.refused && !ready;
  const take = (): string => (lead ? ((lead = false), 'primary') : '');
  // Fill the gaps says where it is ("Filling 2 of 4…"); every other model button waits while one call runs
  const filling = r?.op === 'fill';
  // Every gap is written at the same time: the button says how many are being written, not which one comes next
  const inFlight = filling ? workingOn(d).length : 0;
  const v = s.readiness;
  const research = v && (ready || !researchOpen(s)) ? researchHeaderButton(v.research) : '';
  const lead2 = ready || research ? `${ready ? createButton(s) : ''}${research}` : '';
  const acts = gaps.length
    ? [
        act('Fill the gaps', 'fill', { runs: inFlight ? `Writing ${inFlight} at once…` : 'Filling…', busy: filling, ...(busyAny && !filling ? { off: 'Wait: another action is running.' } : fill.length ? {} : { off: fillOff(d) }) }),
        pending ? act('Accept all', 'accept-all', { aria: `Accept all ${pending} suggestion${pending === 1 ? '' : 's'}`, runs: 'Accepting…', busy: r?.op === 'accept-all', ...(busyAny && r?.op !== 'accept-all' ? { off: 'Wait: another action is running.' } : {}) }) : '',
      ].join('')
    : '';
  const rowAct = (g: (typeof gaps)[number]): string => {
    const sec = g.section;
    // A Defect's field is the reporter's (what they saw): no Suggest, its row takes the person to it
    if (isDefectField(sec)) return `<button type="button" class="act${take() ? ' primary' : ''}" data-act="po-goto" data-po-goto="${sec}">Write it</button>`;
    const writing = (r?.op === 'propose' && r.section === sec) || (filling && workingOn(d).includes(sec as SectionId));
    if (writing) return act('Suggest', 'propose', { id: sec, runs: 'Suggesting…', busy: true });
    if ((sec === 'what' || sec === 'why') && d.suggestions[sec]) return act('Use this', 'accept', { id: sec, cls: take() });
    if (sec === 'edgeCases' && d.edgeCases.some((e) => e.state === 'open' && e.leaning)) return act('Use this', 'edge-accept', { cls: take(), aria: 'Mark each suggested edge case the way it is suggested' });
    if ((fill as readonly PageId[]).includes(sec)) return act('Suggest', 'propose', { id: sec, cls: take(), runs: 'Suggesting…', ...(busyAny ? { off: 'Wait: another action is running.' } : {}) });
    // the row's name is plain text, so a row with nothing to run still has one button that takes the person to its section (a jump, never the page's main button)
    return `<button type="button" class="act" data-act="po-goto" data-po-goto="${sec}">${g.kind === 'confirm' ? 'Review it' : g.kind === 'fix' ? 'Fix it' : 'Write it'}</button>`;
  };
  const pillOf = (g: (typeof gaps)[number]): { text: string; tone: string } => (g.optional && g.kind === 'empty' ? OPTIONAL : GAP_STATE[g.kind]);
  const rows = gaps.map((g) => helpRow({ title: pageLabel(g.section), why: d.issueType === 'Defect' && g.section === 'what' ? 'In your words: what is broken.' : SECTION_WHY[g.section], tone: pillOf(g).tone, pill: pillOf(g), action: rowAct(g), ...(tips.get(g.section) ? { tip: tips.get(g.section)! } : {}), attrs: ` data-help="${g.section}"` })).join('');
  // an open check is a nudge (Create does not wait for it), except a research blocker, which Create does wait for
  const checks = open
    .map((l) =>
      l.id === 'research' && v
        ? checkRow(l, research ? '' : researchHeaderButton(v.research), checkRest(l, v), 'grey')
        : checkRow(l, '<button type="button" class="act" data-act="po-goto" data-po-goto="findings">Show the findings</button>', checkRest(l), l.id === 'blockers' ? 'red' : 'grey'),
    )
    .join('');
  const left = required.length;
  const nudges = gaps.length - required.length + open.filter((l) => l.id !== 'blockers').length;
  const status = left
    ? `${left} thing${left === 1 ? '' : 's'} left before you can create`
    : d.status === 'creating'
      ? 'Creating the ticket in Jira now'
      : d.refused
        ? 'Jira refused the last Create: the card says why'
        : !ready
          ? 'Not ready to create yet: the checks below say why'
          : nudges
            ? `Ready to create · ${nudges} more would make it better`
            : 'Ready to create';
  const ended = s.ended && (s.ended.op === 'fill' || s.ended.op === 'accept-all')
    ? s.ended.ok
      ? `<p class="msg" role="status">${esc(s.ended.text)}</p>`
      : `<div class="u-row u-wrap"><p class="caution tone-red" role="status">${esc(s.ended.text)}</p>${act('Try again', s.ended.op, { runs: 'Filling…' })}</div>`
    : '';
  return sidePanel({
    status,
    ok: ready,
    ...(lead2 ? { lead: lead2 } : {}),
    ...(acts ? { acts } : {}),
    ...(gaps.length ? { next: `${d.id}|${(required[0] ?? gaps[0])!.section}` } : {}),
    ...(filling && d.working ? { busy: `Writing ${listOf(workingOn(d).map((x) => SECTION_LABEL[x]))} at the same time.` } : {}),
    body: `${ended}${rows || checks ? `<div class="phases">${rows}${checks}</div>` : ''}`,
  });
}

// ---------------------------------------------------------------------------------------------------------------------- the template

// One pill set on every section and on its row in the What's left panel: To fill, Confirm, Done (Fix only for a title that is not valid)
const TO_FILL = { text: 'To fill', tone: 'grey' };
/** An empty section Create does not wait for: the panel still asks for it. */
const OPTIONAL = { text: 'Optional', tone: 'blue' };
const CONFIRM = { text: 'Confirm', tone: 'yellow' };
const DONE = { text: 'Done', tone: 'green' };
const FIX = { text: 'Fix', tone: 'yellow' };

/**
 * A section of the template. its one Suggest sits in the header beside the state pill. `value`: what a complete section holds; closed, the header
 * shows it on one line (the question gives way), open, the header shows the question and the value is only in its field (never twice).
 */
/** What is running for a section: it is being written (Suggest or Fill the gaps), another call runs (its Suggest waits), how its last Suggest ended. */
interface SecRun {
  writing: boolean;
  waiting?: string;
  ended?: { ok: boolean; text: string };
}

function section(d: TicketDraft, id: PageId, state: { text: string; tone?: string }, value: string | undefined, body: string, opts: { open: boolean; kept?: boolean; noPropose?: boolean; run?: SecRun }): string {
  const run = opts.run ?? { writing: workingOn(d).includes(id as SectionId) };
  const writing = run.writing || workingOn(d).includes(id as SectionId);
  const propose = opts.noPropose ? '' : act('Suggest', 'propose', { id, cls: 'ghost', aria: `Suggest ${pageLabel(id)}`, runs: 'Suggesting…', busy: writing, ...(!writing && run.waiting ? { off: run.waiting } : {}) });
  // a progress line where the words will come (Dev's running blue), and how the last Suggest ended, in place (a failure with its reason and Try again)
  const working = writing ? `<div class="pline" aria-hidden="true"></div>${busyLine(`The agent is writing ${pageLabel(id)}; it comes back here`)}` : '';
  const ended = !writing && run.ended
    ? run.ended.ok
      ? `<p class="msg" role="status">Suggested. Keep it, change it or remove it.</p>`
      : `<div class="u-row u-wrap"><p class="caution tone-red" role="status">${esc(run.ended.text)}</p>${act('Try again', 'propose', { id, runs: 'Suggesting…' })}</div>`
    : '';
  const v = value?.replace(/\s+/g, ' ').trim();
  const head = `<span class="gt">${esc(pageLabel(id))}</span><span class="gs gq">${esc(pageHint(d, id))}</span>${v ? `<span class="gs gv" title="${esc(v)}">${esc(v)}</span>` : ''}${propose}<span class="pill tone-${state.tone ?? 'grey'}">${esc(state.text)}</span>`;
  // Open or closed is the person's (`kept`: their click, a jump, working in it); only a section they never touched follows its completeness
  return `<details class="tgroup" data-key="po-sec-${id}"${writing || (opts.kept ?? opts.open) ? ' open' : ''}><summary>${SUMMARY_CHEV}${head}</summary><div class="cbody">${working}${ended}${body}</div></details>`;
}

/** `gap`: the section this box is the field of (What's left jumps to it). the box grows with its text (no inner scrollbar, no grip); `h` is its least height. */
export const textbox = (field: string, value: string, label: string, h: number, placeholder = 'Not written yet', gap?: PageId, enter?: boolean): string =>
  `<textarea class="vtext" data-grow${enter ? ' data-po-enter' : ''} data-po-field="${esc(field)}"${gap ? ` data-po-gap="${gap}"` : ''} rows="1" style="min-height: ${h}px" aria-label="${esc(label)}" placeholder="${esc(placeholder)}" spellcheck="true">${esc(value)}</textarea>`;

export const oneLine = (field: string, value: string, label: string, placeholder = 'Not written yet', gap?: PageId): string =>
  `<input class="pg-inp" data-po-field="${esc(field)}"${gap ? ` data-po-gap="${gap}"` : ''} value="${esc(value)}" aria-label="${esc(label)}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="true">`;

/** A list's inline add: the box and its buttons on one row, the same on Acceptance criteria and Edge cases (Enter adds, Shift+Enter is a new line). */
const addRow = (box: string, buttons: string): string => `<div class="u-row cadd">${box}${buttons}</div>`;

function suggestion(d: TicketDraft, which: 'what' | 'why'): string {
  const t = d.suggestions[which];
  if (!t) return '';
  return `<div class="decision tone-blue sug"><p class="dl"><i class="dot tone-blue" aria-hidden="true"></i><span class="lbl tl">Suggestion · it is not in your text</span></p><p class="note">${esc(t)}</p><p class="row-actions">${act('Use this', 'accept', { id: which })}${act(d[which].trim() ? 'Keep mine' : 'Dismiss', 'dismiss', { id: which, cls: 'ghost' })}</p></div>`;
}

const PLACEHOLDER: Readonly<Record<'what' | 'why', string>> = { what: 'Write what should change, in your own words', why: 'Write why it matters, in your own words' };

function intentSection(d: TicketDraft, id: 'what' | 'why', kept?: boolean, run?: SecRun): string {
  const text = d[id].trim();
  const done = !!text && d.intentConfirmed && !d.suggestions[id];
  const state = done ? DONE : text || d.suggestions[id] ? CONFIRM : TO_FILL;
  return section(d, id, state, done ? text : undefined, `${textbox(id, d[id], SECTION_LABEL[id], 56, PLACEHOLDER[id], id)}${suggestion(d, id)}`, { open: !done, kept, ...(run ? { run } : {}) });
}

function titleSection(d: TicketDraft, kept?: boolean, run?: SecRun): string {
  const t = d.title.trim();
  const v = t ? validateTitle(t) : undefined;
  const complete = sectionComplete(d, 'title');
  const state = !t ? TO_FILL : complete ? DONE : FIX;
  const body = [
    oneLine('title', d.title, 'Title', 'Short and direct: letters, digits, spaces and hyphens', 'title'),
    v && !v.ok ? `<p class="caution tone-yellow" role="status">${esc(v.why)}</p>` : t ? `<p class="note2">Branch name: <span class="mono">${esc(slugOf(t))}</span></p>` : '',
  ].join('');
  return section(d, 'title', state, complete ? d.title : undefined, body, { open: !complete, kept, ...(run ? { run } : {}) });
}

/**
 * An edge case's state is ONE segmented control (Dev's `.segmode`, the Dev/PO switch's look): Settled | Inconclusive, the current one selected, none
 * while it is not marked (the person: a pill AND two buttons showed it twice).
 */
function edgeMark(e: TicketDraft['edgeCases'][number], n: number, gap: boolean): string {
  const seg = (label: string, st: 'settled' | 'inconclusive', first: boolean): string =>
    `<button type="button"${e.state === st ? ' class="on"' : ''} aria-pressed="${e.state === st}" data-act="po-draft" data-data="edge-mark" data-id="${n + 1}:${st}"${first && gap ? ' data-po-gap="edgeCases"' : ''}>${label}</button>`;
  return `<div class="segmode segmark" role="group" aria-label="${esc(`Edge case ${n + 1}: ${e.state === 'open' ? 'not marked yet' : e.state}`)}">${seg('Settled', 'settled', true)}${seg('Inconclusive', 'inconclusive', false)}</div>`;
}

function edgeSection(d: TicketDraft, kept?: boolean, run?: SecRun): string {
  const complete = sectionComplete(d, 'edgeCases');
  const inconclusive = d.edgeCases.filter((e) => e.state === 'inconclusive').length;
  const settled = d.edgeCases.filter((e) => e.state === 'settled').length;
  const open = d.edgeCases.filter((e) => e.state === 'open');
  const state = complete ? DONE : d.edgeCases.length ? CONFIRM : TO_FILL;
  const value = d.edgeNone ? 'No edge case is foreseen' : `${d.edgeCases.length} found${settled || inconclusive ? ` · ${settled} settled, ${inconclusive} inconclusive` : ''}${inconclusive ? ' · Refine by Devs' : ''}`;
  const firstOpen = d.edgeCases.findIndex((e) => e.state === 'open');
  const rows = d.edgeCases
    .map(
      (e, n) =>
        `<li><span class="tm mono">${n + 1}</span><span class="rt">${esc(e.text)}${e.state === 'open' && e.leaning ? ` <span class="muted small">${e.leaning === 'settled' ? 'Looks settled.' : 'Needs a developer\'s look.'}</span>` : ''}${e.markedBy && e.state !== 'open' ? ` <span class="muted small">${e.markedBy === 'research' ? `Marked by research${e.why ? `: ${esc(e.why)}` : '.'}` : 'Marked by the agent; research reconsiders it.'}</span>` : ''}</span>${edgeMark(e, n, n === firstOpen)}${act('Remove', 'remove', { id: `edgeCases:${n + 1}`, cls: 'ghost' })}</li>`,
    )
    .join('');
  const leaning = open.filter((e) => e.leaning).length;
  const body = [
    d.edgeCases.length ? `<ul class="rows">${rows}</ul>` : d.edgeNone ? '<p class="muted small">You said no edge case is foreseen.</p>' : '',
    leaning ? `<div class="u-row">${act('Use this', 'edge-accept', { aria: 'Mark each suggested edge case the way it is suggested' })}${act('Keep mine', 'edge-keep', { cls: 'ghost', aria: 'Remove the suggested edge cases not marked yet' })}</div>` : '',
    inconclusive ? `<p class="note2"><span class="chip tone-yellow">Refine by Devs</span> Marked inconclusive, so the ticket gets the label refine-by-devs and developers settle it.</p>` : '',
    addRow(
      textbox('edge-new', '', 'A new edge case', 30, 'Something that could go wrong, or a question still open', firstOpen < 0 ? 'edgeCases' : undefined, true),
      `${act('Add edge case', 'edge-add', { from: 'edge-new', icon: ICON_PLUS })}${d.edgeNone ? act('Edge cases may exist', 'edge-none', { id: 'off', cls: 'ghost' }) : act('No edge cases foreseen', 'edge-none', { id: 'on', cls: 'ghost' })}`,
    ),
  ].join('');
  return section(d, 'edgeCases', state, complete ? value : undefined, body, { open: !complete, kept, ...(run ? { run } : {}) });
}

function accSection(d: TicketDraft, kept?: boolean, run?: SecRun): string {
  const complete = sectionComplete(d, 'accs');
  const n = d.accs.length;
  const rows = d.accs.map((a, i) => `<li><span class="tm mono">${i + 1}</span><span class="rt">${esc(a.text)}</span>${act('Remove', 'remove', { id: `accs:${i + 1}`, cls: 'ghost' })}</li>`).join('');
  const body = [
    n ? `<ul class="rows">${rows}</ul>` : '',
    addRow(textbox('acc-new', '', 'A new acceptance criterion', 30, 'Given ..., when ..., then ...', 'accs', true), act('Add criterion', 'acc-add', { from: 'acc-new', icon: ICON_PLUS })),
  ].join('');
  return section(d, 'accs', complete ? DONE : TO_FILL, complete ? `${n} criteri${n === 1 ? 'on' : 'a'} · ${d.accs[0]!.text}` : undefined, body, { open: !complete, kept, ...(run ? { run } : {}) });
}

// ---- Details (Classification): Priority, Epic, Labels, Components and Team in one row ----------------------------------------------

export function menu(title: string, rows: string, add: { kind: 'epic' | 'label' | 'component'; label: string } | undefined, search: string): string {
  return pickMenu({ title, rows, search, ...(add ? { add: { act: 'po-draft', data: 'adding', id: add.kind, label: add.label } } : {}) });
}

export const mi = (label: string, o: { op: string; id: string; on?: boolean; key?: string; tag?: boolean; extra?: string }): string => pickOption(label, { act: 'po-draft', ...o });

export { tagClass };

/** `oneLine`: a single value (the Epic) stays on one line with an ellipsis, and the whole value is the tooltip (it once wrapped and was cut at a narrow pane). `gap`: What's left jumps here. */
export const pick = (id: PickerId, inner: string, open: boolean, oneLine?: string, gap?: PageId): string =>
  pickTrigger({ act: 'po-draft', data: 'pick-open', id, inner, open, ...(oneLine !== undefined ? { oneLine } : {}), ...(gap ? { gap } : {}) });

export const field = (label: string, trigger: string, menuHtml: string, extra = ''): string => pickField(label, trigger, menuHtml, extra);

export const removable = (name: string, kind: 'labels' | 'components'): string =>
  `<span class="lab ${tagClass(name)}">${esc(name)}<span class="x" role="button" tabindex="0" aria-label="Remove ${esc(name)}" data-act="po-draft" data-data="pick-remove" data-id="${kind}:${esc(name)}">${ICON_X}</span></span>`;

const adder = (kind: 'epic' | 'label' | 'component', s: CreateViewState): string => {
  if (s.adding !== kind) return '';
  const word = { epic: 'epic', label: 'label', component: 'component' }[kind];
  const write = kind !== 'label';
  return `<div class="u-row u-wrap"><input class="pg-inp" data-po-field="new-${kind}" placeholder="${esc(kind === 'label' ? 'A new label (no spaces)' : `Name of the new ${word}`)}" aria-label="New ${word}" autocomplete="off" style="flex: 1 1 140px; width: auto">${act(kind === 'label' ? 'Add label' : `Create ${word} in Jira`, `new-${kind}`, { from: `new-${kind}` })}</div>${write ? `<p class="note2">A new ${word} is a write to Jira. You are asked first${kind === 'component' ? ', and Jira may refuse it without the project administrator right' : ''}.</p>` : ''}`;
};

function classificationSection(s: CreateViewState, run?: SecRun): string {
  const d = s.draft;
  const c = d.classification;
  const lists = s.lists;
  // A batch ticket left as it is takes what the whole batch shares: its Details say so, and "Same as the batch" is the empty choice
  const empty = d.batch ? 'Same as the batch' : 'None';
  const none = `<span class="ph">${empty}</span>`;
  const priority = c.priority ? `<span>${esc(c.priority.value)}</span>` : '<span class="ph">Not chosen</span>';
  const prio = lists
    ? menu('Priority', lists.priorities.map((p) => mi(p, { op: 'pick-priority', id: p, on: c.priority?.value === p })).join('') || '<p class="muted small" style="padding: 4px 10px">No priorities could be read.</p>', undefined, 'Search priorities')
    : '';
  const epicLabel = c.epic ? `<span class="k mono small">${esc(c.epic.key)}</span>${c.epic.summary ? `<span class="pv">${esc(c.epic.summary)}</span>` : ''}` : none;
  const epics = lists
    ? menu(`Epics in use in ${d.project}`, `${mi(empty, { op: 'pick-epic', id: '', on: !c.epic })}${lists.epics.map((e) => mi(e.summary, { op: 'pick-epic', id: e.key, key: e.key, on: c.epic?.key === e.key })).join('')}`, { kind: 'epic', label: 'New epic...' }, 'Search epics')
    : '';
  const labelNames = [...new Set([...(lists?.labels ?? []), ...c.labels])];
  const labels = lists ? menu(`Labels in use in ${d.project} · choose several`, `${mi(empty, { op: 'pick-labels', id: '', on: c.labels.length === 0 })}${labelNames.map((l) => mi(l, { op: 'pick-labels', id: l, on: c.labels.includes(l), tag: true })).join('')}`, { kind: 'label', label: 'New label...' }, 'Search labels') : '';
  const compNames = [...new Set([...(lists?.components ?? []), ...c.components])];
  const comps = lists ? menu(`Components in use in ${d.project} · choose several`, `${mi(empty, { op: 'pick-components', id: '', on: c.components.length === 0 })}${compNames.map((x) => mi(x, { op: 'pick-components', id: x, on: c.components.includes(x), tag: true })).join('')}`, { kind: 'component', label: 'New component...' }, 'Search components') : '';
  // The Plans team (only when the site has a Team field): the person's pick, else the project's own, else Create asks. Its name only: never where it came from.
  const teamInfo = lists?.team;
  const own = teamInfo?.project;
  const teamLabel = c.team ? ('none' in c.team ? '<span>No team</span>' : `<span>${esc(c.team.name)}</span>`) : own ? `<span>${esc(own.name)}</span>` : '<span class="ph">Not known</span>';
  const teamNames = [...(teamInfo?.known ?? [])];
  const picked = c.team && !('none' in c.team) ? c.team : undefined;
  if (picked && !teamNames.some((t) => t.id === picked.id)) teamNames.unshift(picked);
  const teams = teamInfo
    ? menu(
        `Teams in use on this Jira`,
        `${own ? mi(`${own.name} (default)`, { op: 'pick-team', id: '', on: !c.team }) : ''}${mi('No team', { op: 'pick-team', id: 'none', on: !!c.team && 'none' in c.team })}${teamNames.map((t) => mi(t.name, { op: 'pick-team', id: t.id, on: picked?.id === t.id })).join('')}`,
        undefined,
        'Search teams',
      )
    : '';
  const ask = teamAsk(d, lists);
  const complete = sectionComplete(d, 'classification');
  const body = [
    s.listsLoading && !lists ? busyLine("Reading this project's epics, labels and components") : '',
    ...(lists?.problems ?? []).map((p) => `<p class="caution tone-yellow" role="status">${esc(p)}</p>`),
    `<div class="${teamInfo ? 'u-g5' : 'u-g4'} dgrid">`,
    field('Priority', pick('priority', priority, s.open === 'priority', undefined, 'classification'), s.open === 'priority' ? prio : ''),
    field('Epic', pick('epic', epicLabel, s.open === 'epic', c.epic ? `${c.epic.key}${c.epic.summary ? ` ${c.epic.summary}` : ''}` : ''), s.open === 'epic' ? epics : '', adder('epic', s)),
    field('Labels', pick('labels', c.labels.length ? c.labels.map((l) => removable(l, 'labels')).join('') : none, s.open === 'labels'), s.open === 'labels' ? labels : '', adder('label', s)),
    field('Components', pick('components', c.components.length ? c.components.map((l) => removable(l, 'components')).join('') : none, s.open === 'components'), s.open === 'components' ? comps : '', adder('component', s)),
    teamInfo ? field(teamInfo.field, pick('team', teamLabel, s.open === 'team'), s.open === 'team' ? teams : '') : '',
    '</div>',
    ask ? `<p class="caution tone-yellow" role="status">${esc(ask)}</p>` : '',
    c.priority?.inferred && c.priority.reason ? `<p class="note2">Why ${esc(c.priority.value)}: ${esc(c.priority.reason)}</p>` : '',
  ].join('');
  const value = complete ? [`Priority ${c.priority!.value}`, c.epic ? `Epic ${c.epic.key}` : '', c.labels.length ? c.labels.join(', ') : '', c.components.length ? c.components.join(', ') : ''].filter(Boolean).join(' · ') : undefined;
  return section(d, 'classification', complete ? DONE : TO_FILL, value, body, { open: !complete || s.open !== undefined, ...(s.open !== undefined ? { kept: true } : s.sections?.classification !== undefined ? { kept: s.sections.classification } : {}), ...(run ? { run } : {}) });
}

// ---------------------------------------------------------------------------------------------------------------------- the view

/** A section's part of what runs: written now (its Suggest, or Fill the gaps on it), waiting for another call, or how its last Suggest ended. */
function runOf(s: CreateViewState, id: PageId): SecRun {
  const r = s.running;
  const writing = !!r && ((r.op === 'propose' && r.section === id) || (r.op === 'fill' && workingOn(s.draft).includes(id as SectionId)));
  const waiting = r && !writing ? (r.op === 'create' ? 'The ticket is being created.' : `Wait for the agent: it is writing ${r.section ? SECTION_LABEL[r.section] : 'the gaps'}.`) : undefined;
  const e = s.ended && s.ended.op === 'propose' && s.ended.section === id ? { ok: s.ended.ok, text: s.ended.text } : undefined;
  return { writing, ...(waiting ? { waiting } : {}), ...(e ? { ended: e } : {}) };
}

// ---- a Defect's own sections (the same section card; the reporter's words, so no Suggest) -------------------------------------------

const DEFECT_PLACEHOLDER: Readonly<Record<DefectField, string>> = {
  where: 'The page, screen or service where it happens',
  steps: 'One step, then Enter for the next',
  expected: 'What should happen',
  actual: 'What happens instead',
  environment: 'Browser, device, app version',
  severity: '',
};

/** A text field of the Defect template (Where, Expected, Actual, Environment): one growing box, saved as it is typed. */
function defectTextSection(s: CreateViewState, f: DefectField): string {
  const d = s.draft;
  const v = (d.defect?.[f] ?? '').trim();
  const needed = DEFECT_REQUIRED.includes(f);
  const state = v ? DONE : needed ? TO_FILL : { text: 'Optional', tone: 'grey' };
  return section(d, f, state, v || undefined, textbox(`df-${f}`, d.defect?.[f] ?? '', DEFECT_LABEL[f], f === 'environment' || f === 'where' ? 30 : 44, DEFECT_PLACEHOLDER[f], f), { open: !v, kept: s.sections?.[f], noPropose: true });
}

/** Steps to reproduce: one row per step with its Remove, and the inline add (like Acceptance criteria). */
function stepsSection(s: CreateViewState): string {
  const d = s.draft;
  const steps = stepsOf(d);
  const rows = steps.map((t, n) => `<li><span class="tm mono">${n + 1}</span><span class="rt">${esc(t)}</span>${act('Remove', 'step-remove', { id: String(n + 1), cls: 'ghost' })}</li>`).join('');
  const body = [steps.length ? `<ul class="rows">${rows}</ul>` : '', addRow(textbox('df-steps-new', '', 'A new step', 30, DEFECT_PLACEHOLDER.steps, steps.length ? undefined : 'steps', true), act('Add step', 'step-add', { from: 'df-steps-new', icon: ICON_PLUS }))].join('');
  return section(d, 'steps', steps.length ? DONE : TO_FILL, steps.length ? `${steps.length} step${steps.length === 1 ? '' : 's'}` : undefined, body, { open: !steps.length, kept: s.sections?.steps, noPropose: true });
}

/** Severity: the shared picker (the value goes to the description's Severity section, as it always did). */
function severitySection(s: CreateViewState): string {
  const d = s.draft;
  const v = (d.defect?.severity ?? '').trim();
  const names = [...new Set([...SEVERITIES, ...(v ? [v] : [])])];
  const list = menu('Severity', `${mi('None', { op: 'pick-severity', id: '', on: !v })}${names.map((x) => mi(x, { op: 'pick-severity', id: x, on: v === x })).join('')}`, undefined, 'Search severities');
  const body = `<div class="u-g4 dgrid">${field('Severity', pick('severity', v ? `<span>${esc(v)}</span>` : '<span class="ph">Not chosen</span>', s.open === 'severity', undefined, 'severity'), s.open === 'severity' ? list : '')}</div>`;
  return section(d, 'severity', v ? DONE : { text: 'Optional', tone: 'grey' }, v || undefined, body, { open: !v || s.open === 'severity', ...(s.open === 'severity' ? { kept: true } : { kept: s.sections?.severity }), noPropose: true });
}

/** The type of a draft on its own page, one segmented control (a batch ticket's is in its row): switching keeps everything typed. */
function typeControl(d: TicketDraft): string {
  if (d.batch) return '';
  const type = d.issueType ?? 'Story';
  return `<div class="u-row ttype"><span class="lbl">Type</span><span class="segmode segmark" role="group" aria-label="Type">${ISSUE_TYPES.map((x) => `<button type="button"${x === type ? ' class="on"' : ''} aria-pressed="${x === type}" data-act="po-draft" data-data="set-type" data-id="${x}">${x}</button>`).join('')}</span></div>`;
}

/** A batch ticket's open row: What and Why typed there wait for the person's Confirm, which is the single page's own intent card. */
export const intentCardIfTyped = (s: CreateViewState): string => (cardLeads(s.draft) && !(s.draft.batch && s.draft.issueType === 'Defect') ? renderCard(s) : '');

/** The template's sections (Title, What, Why, Acceptance criteria, Edge cases, Details): the Create view's, and a batch ticket followed on its own shows the same. */
export function templateBody(s: CreateViewState): string {
  const d = s.draft;
  const html: Readonly<Record<PageId, () => string>> = {
    title: () => titleSection(d, s.sections?.title, runOf(s, 'title')),
    what: () => intentSection(d, 'what', s.sections?.what, runOf(s, 'what')),
    why: () => intentSection(d, 'why', s.sections?.why, runOf(s, 'why')),
    accs: () => accSection(d, s.sections?.accs, runOf(s, 'accs')),
    edgeCases: () => edgeSection(d, s.sections?.edgeCases, runOf(s, 'edgeCases')),
    classification: () => classificationSection(s, runOf(s, 'classification')),
    where: () => defectTextSection(s, 'where'),
    steps: () => stepsSection(s),
    expected: () => defectTextSection(s, 'expected'),
    actual: () => defectTextSection(s, 'actual'),
    environment: () => defectTextSection(s, 'environment'),
    severity: () => severitySection(s),
  };
  // No "Template" kicker and no type pill here: the issue type is beside the title in the header
  return [
    d.note ? `<p class="caution tone-yellow" role="status">${esc(d.note)}</p>` : '',
    typeControl(d),
    `<div class="tsecs" data-po-template data-draft="${esc(d.id)}">${pageSectionsOf(d).map((id) => html[id]()).join('')}</div>`,
  ].join('');
}

/** The findings of this draft's research (with Overrule / Accept fix) and the sources read, under the Definition of Ready. */
function renderResearchFindings(s: CreateViewState): string {
  const r = s.research?.research;
  if (!r) return '';
  return `<section class="card" data-po-gap="findings" tabindex="-1">${r.caution ? `<p class="caution tone-yellow">${esc(r.caution)}</p>` : ''}${r.partial ? `<p class="note2">${esc(r.partial)}</p>` : ''}${(r.notes ?? []).map((n) => `<p class="note2">${esc(n)}</p>`).join('')}${r.edgeLine ? `<p class="msg" role="status">${esc(r.edgeLine)}</p>` : ''}${r.findings ? renderFindings(r.findings, r.droppedLine) : ''}${r.description ? `<p class="lbl">Goes into the description</p><pre class="note2 wb-desc">${esc(r.description)}</pre>` : ''}${r.sources ? renderSources(r.sources) : ''}</section>`;
}

export function renderCreate(s: CreateViewState): string {
  const d = s.draft;
  const template = `<section class="card ctemplate">${templateBody(s)}</section>`;
  const panel = renderWhatsLeft(s);
  const main = [
    renderCard(s),
    // The Definition of Ready is in the What's left panel (one list of what is left), not a second list here
    renderResearchFindings(s),
    template,
  ].join('');
  // The header (Back, the ticket, its title and the steps) is the first thing on the page; then What's left beside the sections (the board's sidecar)
  return [
    `<div class="focus" data-view="create" data-id="${esc(d.id)}">`,
    renderHeader(s),
    s.busy ? busyLine(s.busy) : '',
    s.message ? `<p class="msg" role="status">${esc(s.message)}</p>` : '',
    withPanel(panel, main),
    '</div>',
  ].join('');
}
