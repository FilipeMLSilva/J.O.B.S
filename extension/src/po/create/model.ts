// S2: the Create draft, as plain data and pure functions. A draft is "Ticket #n" (po/tracker/creations.ts): local only until it is created, saved on every
// change. The template, in the order of the frames (canvas-v23 `w-create-draft`, `w-create-review`): What, Why (the two are the INTENT), Title, Edge cases,
// ACCs, Classification. `vscode`-free; nothing here reads Jira or a model.

import { ticketBody } from '../../viewers/handoff.js';
import type { PoLifecycleConfig, ProjectLists } from '../actions/types.js';

export const SECTIONS = ['what', 'why', 'title', 'edgeCases', 'accs', 'classification'] as const;
export type SectionId = (typeof SECTIONS)[number];
// The page's words (the person's request: plain, friendly): "Acceptance criteria" and "Details" on the page, the bar, the gap strip and the chat's summary.
export const SECTION_LABEL: Readonly<Record<SectionId, string>> = { what: 'What', why: 'Why', title: 'Title', edgeCases: 'Edge cases', accs: 'Acceptance criteria', classification: 'Details' };
/** The order a person thinks in, for the page, its bar and its gap strip. Proposals still run in SECTIONS order (the intent first; criteria after edge cases). */
export const PAGE_SECTIONS: readonly SectionId[] = ['title', 'what', 'why', 'accs', 'edgeCases', 'classification'];
/** The two sections that are the intent: a person writes them, only a person's own act puts text in them. */
export const INTENT_SECTIONS = ['what', 'why'] as const;
export type IntentSection = (typeof INTENT_SECTIONS)[number];
export const isIntentSection = (s: string): s is IntentSection => (INTENT_SECTIONS as readonly string[]).includes(s);
export const isSectionId = (s: string): s is SectionId => (SECTIONS as readonly string[]).includes(s);

/** The hint beside each section's name: 2.5.4, one short question each, and never where the words come from. */
export const SECTION_HINT: Readonly<Record<SectionId, string>> = {
  what: 'What should change?',
  why: 'Why does it matter?',
  title: 'What do we call it?',
  edgeCases: 'What could go wrong or is still open?',
  accs: "How will we know it's done?",
  classification: 'Priority, epic, labels, components and team',
};

export type EdgeState = 'open' | 'settled' | 'inconclusive';

/** The sections the model is writing now (several while Fill the gaps runs them at the same time). */
export const workingOn = (d: { working?: { section: SectionId; sections?: SectionId[] } }): SectionId[] => (d.working ? d.working.sections ?? [d.working.section] : []);
/** Who wrote an item: the person, or a proposal the person kept (still marked so the panel can say so). */
export type ItemBy = 'person' | 'proposed';

export interface EdgeCase {
  id: string;
  text: string;
  /** `open` = nobody has looked at it yet (a proposal); the person marks it Settled or Inconclusive. */
  state: EdgeState;
  by: ItemBy;
  /** A proposal's own lean ("I could not settle this from What and Why alone"). */
  leaning?: 'settled' | 'inconclusive';
  /**
   * The mark was not the person's click. `agent`: Fill the gaps marked it with its
   * lean; `research`: research marked it from what it found (`why`: in plain words, with the place to look). The person's own mark clears it.
   */
  markedBy?: 'agent' | 'research';
  why?: string;
}

export interface Acc {
  id: string;
  text: string;
  by: ItemBy;
}

/** A choice of epic: an existing one of the project, a new one just made (a Jira write the person agreed to), or none. */
export interface EpicChoice {
  key: string;
  summary?: string;
}

export interface PriorityChoice {
  value: string;
  /** Proposed by the agent: the panel tags it "Inferred" until the person picks one themself. */
  inferred: boolean;
  /** Why the agent leans that way, one plain sentence. */
  reason?: string;
}

/** The Plans team the person picked, or their explicit "no team". Absent: the project's own (jobs.jira.teams, learned, or its sister tickets' team). */
export type TeamChoice = { id: string; name: string } | { none: true };

export interface Classification {
  priority?: PriorityChoice;
  epic?: EpicChoice;
  labels: string[];
  components: string[];
  team?: TeamChoice;
}

export type DraftWork = { section: SectionId; since: number } | undefined;

// ---- a ticket that is one line of a batch ----------------------------------------------------------------------------

/** The type of a batch ticket. Create (one ticket) always makes a Story. */
export const ISSUE_TYPES = ['Story', 'Defect', 'Task'] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];
export const isIssueType = (s: string): s is IssueType => (ISSUE_TYPES as readonly string[]).includes(s);

/** The Defect template, in the frames' order. The first four block Create; Environment and Severity are asked but never block. */
export const DEFECT_FIELDS = ['where', 'steps', 'expected', 'actual', 'environment', 'severity'] as const;
export type DefectField = (typeof DEFECT_FIELDS)[number];
export const DEFECT_LABEL: Readonly<Record<DefectField, string>> = { where: 'Where', steps: 'Steps to reproduce', expected: 'Expected', actual: 'Actual', environment: 'Environment', severity: 'Severity' };
export const DEFECT_REQUIRED: readonly DefectField[] = ['where', 'steps', 'expected', 'actual'];
export const isDefectField = (s: string): s is DefectField => (DEFECT_FIELDS as readonly string[]).includes(s);

// ----a Defect's page is the same sections, its own ones ----------------------------

/** A section of the page: one of every ticket's, or one of the Defect template's fields. */
export type PageId = SectionId | DefectField;
/** A Defect's sections, in the order a reporter thinks in. No Why (its What is the report), no Acceptance criteria (the Defect template has none). */
export const DEFECT_PAGE: readonly PageId[] = ['title', 'what', 'steps', 'expected', 'actual', 'where', 'environment', 'severity', 'edgeCases', 'classification'];
export const DEFECT_HINT: Readonly<Record<DefectField, string>> = {
  where: 'Where does it happen?',
  steps: 'How do we see it happen?',
  expected: 'What should happen?',
  actual: 'What happens instead?',
  environment: 'Browser, device or version (optional)',
  severity: 'How bad is it? (optional)',
};
/** The severities the picker offers (the value is written as the description's "Severity" section, as before). */
export const SEVERITIES = ['Blocker', 'Critical', 'Major', 'Minor', 'Trivial'] as const;
export const pageSectionsOf = (d: { issueType?: string }): readonly PageId[] => (d.issueType === 'Defect' ? DEFECT_PAGE : PAGE_SECTIONS);
export const pageLabel = (id: PageId): string => (isDefectField(id) ? DEFECT_LABEL[id] : SECTION_LABEL[id]);
export const pageHint = (d: { issueType?: string }, id: PageId): string => (isDefectField(id) ? DEFECT_HINT[id] : d.issueType === 'Defect' && id === 'what' ? 'What is broken?' : SECTION_HINT[id]);
/** A Defect's Steps to reproduce, one step a line (the description keeps them as the lines they are). */
export const stepsOf = (d: { defect?: Partial<Record<DefectField, string>> }): string[] => (d.defect?.steps ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

/** A possible existing Jira ticket for a line (read-only search, or the person's own "maybe SHOP-44"). Never linked, closed or marked duplicate by J.O.B.S. */
export interface MaybeExisting {
  key: string;
  summary?: string;
  /** The person's answer: `new` (create it anyway, the default) or `skip` (it exists; leave this line out). Unset = still a Gap. */
  choice?: 'new' | 'skip';
}

/** What makes a draft one line of a batch. */
export interface BatchMeta {
  /** "Batch #3". */
  id: string;
  /** The line as pasted. */
  line: string;
  order: number;
  /** The first ticket this line repeats: "Merged into Ticket #14". */
  mergedInto?: string;
  /** The person dropped it: not created. */
  dropped?: boolean;
  maybe?: MaybeExisting;
  /** The sections the chat (not the panel) filled, for the "filled from chat" tag. */
  fromChat?: string[];
  /** The person chose this ticket's type (for it alone, or with the batch); until then its type is a default, never shown as chosen. */
  typed?: boolean;
}

/** A batch ticket's type was chosen by the person: for the whole batch (`batchType`), or for this ticket in its row. */
export const typeChosen = (t: TicketDraft, batchType?: string): boolean => !!batchType || t.batch?.typed === true;

export interface TicketDraft {
  /** "Ticket #8". */
  id: string;
  project: string;
  what: string;
  why: string;
  /** What the model suggested beside the person's text. Never in the field until the person accepts (hardline 1). */
  suggestions: { what?: string; why?: string };
  /** The person confirmed What and Why as they are now (`confirmedFor`); editing either takes it back. */
  intentConfirmed: boolean;
  /** Who and how What and Why got their words, for the "You validated it" line of the created ticket. */
  intentSource?: 'typed' | 'accepted-suggestion' | 'chat-quote' | 'mixed';
  /** When the person confirmed What and Why (ms). */
  intentConfirmedAt?: number;
  title: string;
  titleBy: ItemBy;
  edgeCases: EdgeCase[];
  /** "No edge cases foreseen", the person's own statement. */
  edgeNone: boolean;
  accs: Acc[];
  classification: Classification;
  /** The model is writing a proposal for this section right now (`sections`, every one being written at the same time by Fill the gaps). */
  working?: { section: SectionId; since: number; sections?: SectionId[] };
  /** The last plain sentence about a proposal that did not work ("The model did not answer"). */
  note?: string;
  status: 'drafting' | 'creating' | 'created';
  /** Absent = Story. */
  issueType?: IssueType;
  /** The Defect template's fields (a Defect only). */
  defect?: Partial<Record<DefectField, string>>;
  /** Present when this ticket is one line of a batch (S3); it is an S2 draft all the same, in the same store. */
  batch?: BatchMeta;
  /** S5 finish (Exact matches switch): what an autonomous act put in Classification (an existing epic, label or component that fit exactly). Shown as applied; undone before Create. */
  autoMatch?: { epic?: string; labels: string[]; components: string[] };
  /** The key of an EXISTING (unfinished) ticket this draft was opened from: Create then UPDATES that ticket instead of making a new one. */
  updates?: string;
  /** The description of that ticket when the draft was opened; the write refuses when the ticket's description is no longer that (someone edited it meanwhile). */
  updatesBase?: string;
  /** The ITSM ticket this draft was made from (Create story, `INC0012345`): one draft per ticket; once created, the ITSM item links to the Jira key. */
  itsm?: string;
  /** The Dev ticket whose run handed this follow-up over to PO mode (its plan's `handovers`). What and Why came as suggestions, for the person to confirm. */
  fromDev?: string;
  /** The ad-hoc work (its J.O.B.S id and name) this draft was started from: its chat, commits and diff go with every proposal. Never shown on the page. */
  adhoc?: { id: string; title?: string };
  createdKey?: string;
  /** A refusal from Jira on the last Create, in plain words. */
  refused?: string;
  createdAt: number;
  updatedAt: number;
  seq: number;
}

export const blankDraft = (id: string, project: string, now: number): TicketDraft => ({
  id,
  project,
  what: '',
  why: '',
  suggestions: {},
  intentConfirmed: false,
  title: '',
  titleBy: 'person',
  edgeCases: [],
  edgeNone: false,
  accs: [],
  classification: { labels: [], components: [] },
  status: 'drafting',
  createdAt: now,
  updatedAt: now,
  seq: 0,
});

// ---- the Title: short, direct, no special characters (becomes the developer's branch slug) ---------------------------------------

export const TITLE_MIN = 3;
export const TITLE_MAX = 72;

/** The word shown to a person when a title is refused, and nothing else is written. */
export type TitleCheck = { ok: true; title: string } | { ok: false; why: string };

/** Letters, digits, single spaces and hyphens, 3 to 72 characters: what survives as a branch name. */
export function validateTitle(raw: string): TitleCheck {
  const t = raw.replace(/\s+/g, ' ').trim();
  if (t.length < TITLE_MIN) return { ok: false, why: `The title needs at least ${TITLE_MIN} characters.` };
  if (t.length > TITLE_MAX) return { ok: false, why: `The title is ${t.length} characters; keep it under ${TITLE_MAX + 1}, short and direct.` };
  if (/^[-\s]|[-\s]$/.test(t)) return { ok: false, why: 'The title cannot start or end with a space or a hyphen.' };
  if (/['‘’`]/.test(t)) return { ok: false, why: `The title has an apostrophe. It is not allowed, so the title works as a branch name: write "guest basket", not "guest's basket", and "does not", not "doesn't".` };
  const bad = [...new Set([...t].filter((c) => !/[\p{L}\p{N} -]/u.test(c)))];
  if (bad.length) return { ok: false, why: `The title has special characters (${bad.slice(0, 6).map((c) => `"${c}"`).join(' ')}). Use letters, digits, spaces and hyphens, so it works as a branch name.` };
  if (/--/.test(t)) return { ok: false, why: 'The title has a double hyphen.' };
  if (!/[\p{L}\p{N}]/u.test(t)) return { ok: false, why: 'The title needs letters or digits.' };
  return { ok: true, title: t };
}

/** The nearest valid title for a model's proposal: special characters dropped, spaces collapsed, cut at a word at most TITLE_MAX long. Undefined when nothing usable is left. */
export function sanitizeTitle(raw: string): string | undefined {
  let t = raw
    .replace(/['‘’]s(?![\p{L}\p{N}])/gu, '') // a possessive ("guest's basket") reads right without it ("guest basket"); other quotes are only dropped
    .replace(/[‘’“”'"`]/g, '')
    .replace(/[^\p{L}\p{N} -]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/-{2,}/g, '-')
    .replace(/^[-\s]+|[-\s]+$/g, '');
  if (t.length > TITLE_MAX) t = t.slice(0, TITLE_MAX).replace(/\s+\S*$/, '').replace(/[-\s]+$/g, '');
  const v = validateTitle(t);
  return v.ok ? v.title : undefined;
}

/** The branch-safe slug of a valid title: lower case, ASCII, words joined by hyphens, at most 50 characters. */
export function slugOf(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
}

// ---- completeness -----------------------------------------------------------------------------------------------------------

/** Why a section is not complete yet, or undefined when it is. */
export function sectionGap(d: TicketDraft, s: SectionId): string | undefined {
  switch (s) {
    case 'what':
      return d.what.trim() ? undefined : 'Write What needs to be done or changed.';
    case 'why':
      return d.why.trim() ? undefined : 'Write Why it is needed.';
    case 'title': {
      if (!d.title.trim()) return 'The title is not written yet.';
      const v = validateTitle(d.title);
      return v.ok ? undefined : v.why;
    }
    case 'edgeCases':
      if (d.edgeNone) return undefined;
      if (d.edgeCases.length === 0) return 'Write an edge case, or say none is foreseen.';
      return d.edgeCases.some((e) => e.state === 'open') ? 'Mark each edge case Settled or Inconclusive.' : undefined;
    case 'accs':
      return d.accs.length > 0 ? undefined : 'Write at least one acceptance criterion.';
    case 'classification':
      return d.classification.priority ? undefined : 'Choose a priority.';
  }
}

export const sectionComplete = (d: TicketDraft, s: SectionId): boolean => sectionGap(d, s) === undefined;

/** The intent (What and Why) is written and the person confirmed it. Every other Propose waits for this. A Defect has no Why: its What is the line the person wrote. */
export const intentReady = (d: TicketDraft): boolean => d.intentConfirmed && !!d.what.trim() && (d.issueType === 'Defect' || !!d.why.trim());

/** One thing a batch ticket still needs from the person. `required` ones block Create. */
export interface BatchGap {
  /** `why`, `title`, `maybe`, or a Defect field. */
  id: string;
  label: string;
  question: string;
  required: boolean;
}

/** What a batch ticket still lacks (empty = ready). A dropped or merged line lacks nothing: it is not created. */
export function batchGaps(d: TicketDraft): BatchGap[] {
  const b = d.batch;
  if (!b || b.dropped || b.mergedInto) return [];
  const out: BatchGap[] = [];
  if (b.maybe && !b.maybe.choice) out.push({ id: 'maybe', label: `Maybe ${b.maybe.key}`, question: `${b.maybe.key}${b.maybe.summary ? ` (${b.maybe.summary})` : ''} may already cover this. Create a new one anyway, or leave this line out?`, required: true });
  if (d.title.trim() === '' || !validateTitle(d.title).ok) out.push({ id: 'title', label: 'Title', question: 'The line could not be made into a short title without special characters. Write one.', required: true });
  if (d.issueType === 'Defect') {
    for (const f of DEFECT_FIELDS) if (!(d.defect?.[f] ?? '').trim()) out.push({ id: f, label: DEFECT_LABEL[f], question: `${DEFECT_LABEL[f]}?`, required: DEFECT_REQUIRED.includes(f) });
  } else if (!d.why.trim() || !d.intentConfirmed) {
    out.push({ id: 'why', label: 'Why', question: 'Why is this needed?', required: true });
  }
  return out;
}

export const batchBlockers = (d: TicketDraft): BatchGap[] => batchGaps(d).filter((g) => g.required);

/** The sections still to do, in template order. */
export const openSections = (d: TicketDraft): SectionId[] => SECTIONS.filter((s) => !(d.issueType === 'Defect' && (s === 'why' || s === 'accs')) && !sectionComplete(d, s));

/** The create bar: the sections in page order, then Research and Create. `current` is the first step not done; Research is done when the Definition of Ready's research line holds. */
export const CREATE_STEPS: readonly string[] = [...PAGE_SECTIONS.map((s) => SECTION_LABEL[s]), 'Research', 'Create'];
export function createStage(d: TicketDraft, researched = false): number {
  // The bar follows the page (Title first). What and Why are "done" only once the person confirmed them; a Defect's fields once written.
  const page = pageSectionsOf(d);
  const i = page.findIndex((s) => (isDefectField(s) ? DEFECT_REQUIRED.includes(s) && !(d.defect?.[s] ?? '').trim() : isIntentSection(s) ? !intentReady(d) : !sectionComplete(d, s)));
  return i < 0 ? (researched ? page.length + 1 : page.length) : i;
}
/** The bar's steps for this draft (a Defect's sections, or every ticket's), then Research and Create. */
export const createStepsOf = (d: { issueType?: string }): string[] => [...pageSectionsOf(d).map(pageLabel), 'Research', 'Create'];

// ---- the gaps (the "What's left" strip) and what Fill the gaps proposes ----------------------------------------------------

/** `empty`: nothing written; `confirm`: words wait for the person's OK (unconfirmed What / Why, a suggestion, an unmarked edge case); `fix`: a title that is not valid. */
export type GapKind = 'empty' | 'confirm' | 'fix';
export interface Gap {
  section: PageId;
  kind: GapKind;
  /** Create does not wait for it; the page still asks for it (a nudge). */
  optional?: boolean;
}

/**
 *the sections Create does not wait for.
 */
export const OPTIONAL_SECTIONS: readonly SectionId[] = ['edgeCases', 'accs'];
export const isOptionalSection = (s: string): boolean => (OPTIONAL_SECTIONS as readonly string[]).includes(s);
/** The sections Create still waits for (Title, What, Why, a priority; a Defect's What). */
export const requiredOpen = (d: TicketDraft): SectionId[] => openSections(d).filter((s) => !isOptionalSection(s));

/** What is left on a draft, one entry per section, in page order: the required ones and (`optional`) the ones the page nudges for. */
export function gapsOf(d: TicketDraft): Gap[] {
  const out: Gap[] = [];
  for (const s of pageSectionsOf(d)) {
    if (isDefectField(s)) {
      if (DEFECT_REQUIRED.includes(s) && !(d.defect?.[s] ?? '').trim()) out.push({ section: s, kind: 'empty' });
      continue;
    }
    if (isIntentSection(s)) {
      if (s === 'why' && d.issueType === 'Defect') continue;
      if (d[s].trim() && d.intentConfirmed && !d.suggestions[s]) continue;
      out.push({ section: s, kind: d[s].trim() || d.suggestions[s] ? 'confirm' : 'empty' });
    } else if (!sectionComplete(d, s)) {
      out.push({ section: s, kind: s === 'title' && d.title.trim() ? 'fix' : s === 'edgeCases' && d.edgeCases.length ? 'confirm' : 'empty', ...(isOptionalSection(s) ? { optional: true } : {}) });
    }
  }
  return out;
}

/**
 * The EMPTY sections Fill the gaps asks the agent for, in proposal order (SECTIONS). What and Why only as a suggestion beside an empty field, and only with
 * something to draw it from (the other half of the intent, or the ad-hoc work the draft was started from); the rest only after the person confirmed the intent.
 */
export function gapsToFill(d: TicketDraft): SectionId[] {
  const out: SectionId[] = [];
  for (const s of INTENT_SECTIONS) {
    if (s === 'why' && d.issueType === 'Defect') continue;
    const other = s === 'what' ? d.why : d.what;
    if (!d[s].trim() && !d.suggestions[s] && (!!d.adhoc || !!other.trim())) out.push(s);
  }
  if (!intentReady(d)) return out;
  if (!d.title.trim()) out.push('title');
  if (!d.edgeNone && d.edgeCases.length === 0) out.push('edgeCases');
  if (d.accs.length === 0 && d.issueType !== 'Defect') out.push('accs');
  if (!d.classification.priority) out.push('classification');
  return out;
}

/** Proposals waiting for the person's one click: a What / Why suggestion, an edge case not marked yet that carries the agent's lean. */
export const pendingProposals = (d: TicketDraft): number => (d.suggestions.what ? 1 : 0) + (d.suggestions.why ? 1 : 0) + d.edgeCases.filter((e) => e.state === 'open' && e.leaning).length;

/** Everything is complete and the person confirmed the intent: Create may be offered. */
export const readyToCreate = (d: TicketDraft): boolean =>
  d.batch
    ? d.status === 'drafting' && !d.batch.dropped && !d.batch.mergedInto && batchBlockers(d).length === 0
    : d.status === 'drafting' && intentReady(d) && requiredOpen(d).length === 0 && (d.issueType !== 'Defect' || DEFECT_REQUIRED.every((f) => (d.defect?.[f] ?? '').trim()));

/** The refine-by-devs label goes on a ticket only when the person marked an edge case Inconclusive (never by default). */
// An edge case nobody marked (Create no longer waits for the marks) is not settled: it goes to the developers like an inconclusive one
export const needsDevRefinement = (d: TicketDraft): boolean => !d.edgeNone && d.edgeCases.some((e) => e.state !== 'settled');

/** The tracker row's words: what the draft waits on. */
export function waitingLine(d: TicketDraft): string {
  if (!intentReady(d)) return 'Confirm what and why';
  const open = requiredOpen(d);
  if (open.length) return `${open.length} of ${SECTIONS.length} sections left`;
  const optional = openSections(d).length;
  return optional ? `Ready to create · ${optional} optional left` : 'Ready to create';
}

// ---- what goes to Jira -------------------------------------------------------------------------------------------------------

const INCONCLUSIVE_SUFFIX = ' (inconclusive: the developers refine this)';

/** The description in the 2.2.2 layout (viewers/handoff.ts `ticketBody`): What (under its own heading), then Why, then the edge cases. The criteria are NOT here: they go to the Acceptance Criteria field. */
export function descriptionOf(d: TicketDraft): string {
  if (d.issueType === 'Defect') {
    const parts = [d.what.trim(), ...DEFECT_FIELDS.filter((f) => (d.defect?.[f] ?? '').trim()).map((f) => `## ${DEFECT_LABEL[f]}\n${(d.defect![f] ?? '').trim()}`)];
    return `${parts.join('\n\n')}\n`;
  }
  return ticketBody({
    title: d.title,
    story: d.what.trim(),
    criteria: [],
    why: d.why.trim(),
    edgeCases: d.edgeNone ? [] : d.edgeCases.map((e) => (e.state !== 'settled' ? `${e.text.trim()}${INCONCLUSIVE_SUFFIX}` : e.text.trim())),
  });
}

/** An edge case line as the ticket's description carries it, back to its text and state (the created ticket's Edge cases tab). */
export function parseEdgeLine(line: string): { text: string; state: 'settled' | 'inconclusive' } {
  line = line.replace(/\\([()])/g, '$1').trim();
  return line.endsWith(INCONCLUSIVE_SUFFIX) ? { text: line.slice(0, -INCONCLUSIVE_SUFFIX.length), state: 'inconclusive' } : { text: line, state: 'settled' };
}

/** The team the ticket will be created with, in words ("Falcon Team, from ACME-2084"), or undefined when it has none. */
export function teamLine(d: TicketDraft, lists: ProjectLists | undefined): string | undefined {
  const t = d.classification.team;
  if (t) return 'none' in t ? undefined : `${t.name}, your choice`;
  const own = lists?.team?.project;
  if (!own) return undefined;
  return own.source === 'setting' ? `${own.name}, from jobs.jira.teams` : own.from ? `${own.name}, from ${own.from}` : `${own.name}, remembered for ${d.project}`;
}

/** The team the ticket will be created with, its name only (the page never says where it came from); undefined when it has none. */
export function teamName(d: TicketDraft, lists: ProjectLists | undefined): string | undefined {
  const t = d.classification.team;
  if (t) return 'none' in t ? undefined : t.name;
  return lists?.team?.project?.name;
}

/** Create asks this when the draft names no team and none is known for its project (the site has a Team field); undefined otherwise. */
export function teamAsk(d: TicketDraft, lists: ProjectLists | undefined): string | undefined {
  if (d.classification.team || !lists?.team || lists.team.project) return undefined;
  return `Which team owns this ticket? None found on ${d.project}'s recent tickets. Pick one under Details, or No team.`;
}

/**
 * The labels a new ticket carries: the person's own, and the PO lifecycle label per `jobs.po.lifecycle.*` (labels mode only).EVERY created ticket goes to the developers, Refine by Devs.
 */
export function labelsFor(d: TicketDraft, lc: PoLifecycleConfig): string[] {
  const life = lc.mode === 'labels' && lc.refineByDevs ? [lc.refineByDevs] : [];
  return [...new Set([...d.classification.labels, ...life])];
}

/** The same draft's content as one string, so a "yes" given for one state of the draft cannot be used for another. */
export function fingerprint(d: TicketDraft): string {
  const s = JSON.stringify([d.project, d.what, d.why, d.title, d.edgeNone, d.edgeCases.map((e) => [e.text, e.state]), d.accs.map((a) => a.text), d.classification]);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
