// What the shipped ticket focus needs to draw an ITSM item. Pure: the record, J.O.B.S's link memory, the Activity log, the journal and the
// open consent card come in; the story (a bare ITSM ticket has no Jira story: its short description and description are the story), the SLA card, the
// Activity events, the ghost actions and the consent card as the shipped `.decision` card come out. cockpit/focus.ts draws them; panel.ts only gathers.
//
//   bare            no Jira counterpart: the ITSM ticket is the whole story (header: ITSM number, "<group> · <class> · <state> · <assignee>"; One button =
//                   Assign to me, then Triage; the SLA card where the criteria card stands).
//   with counterpart the focus is the Jira ticket's own, under the ITSM key (the panel passes the Jira story and the shipped Start control); this adds
//                   the SLA card, the ITSM Activity and the actions.

import type { TicketStory } from '../acceptance/story.js';
import type { FocusAction, FocusDecision, TimelineEvent } from '../cockpit/focus.js';
import type { SnowJournalEntry } from '../servicenow/types.js';
import { ITSM_ACTION_LABEL, ITSM_CONFIRM_LABEL, type ItsmActionKind, type ItsmCard } from './actions.js';
import type { ItsmActivityLine } from './activity.js';
import { stateKind } from './model.js';
import { snowTime } from './read.js';
import { slaCard, type SlaCard } from './slaCard.js';
import type { ItsmRecord } from './types.js';

/** What the focus draws of an ITSM item, beside the shipped ticket focus. */
export interface ItsmFocusInput {
  number: string;
  className: string;
  /** No Jira counterpart. */
  bare: boolean;
  jira?: string;
  sla?: SlaCard;
  /** Newest first: the Activity log of the item and its journal. */
  activity: TimelineEvent[];
  /** The ghost buttons under the tabs. */
  actions: FocusAction[];
  /** A consent card open on this ticket, drawn as the shipped decision card. */
  decision?: FocusDecision;
  url?: string;
}

export const EDITOR_ID = 'itsm-text';

const snippet = (s: string, n = 220): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** The synthetic story of a bare ITSM ticket: the short description and the description (an incident has no acceptance criteria). */
export function itsmStory(rec: ItsmRecord, description: string | undefined, now: number): TicketStory {
  const desc = (description ?? '').trim();
  const text = desc && desc !== rec.shortDescription ? `${rec.shortDescription}\n\n${desc}` : rec.shortDescription;
  void now;
  return {
    key: rec.number,
    summary: rec.shortDescription,
    type: rec.className,
    status: rec.state.label || rec.state.value,
    reporter: '',
    assignee: rec.assignee?.name ?? null,
    description: text,
    ...(rec.url ? { url: rec.url } : {}),
    criteria: { key: rec.number, empty: true, source: 'none', confidence: 0, confidenceLevel: 'low', headline: 'Tickets in ServiceNow have no acceptance criteria', rows: [], generalQuestions: [], looked: [], actions: { propose: false, needsConfirmation: false } },
    beforeYouStart: [],
  };
}

/** The Activity events of one ITSM item: its log (what changed, what the person did) and its journal, newest first. */
export function itsmEvents(lines: readonly ItsmActivityLine[], journal: readonly SnowJournalEntry[], me: { userName: string; name: string }): TimelineEvent[] {
  const mine = new Set([me.userName.toLowerCase(), me.name.toLowerCase()]);
  const out: TimelineEvent[] = lines.map((l) => ({ at: l.at, text: l.text, ...(l.kind === 'sla' ? { tone: 'yellow' as const } : l.kind === 'triage' ? { tone: 'blue' as const } : {}) }));
  // The poll already told a new comment as an Activity line (its text in it): the same entry is not listed twice, but the line gets the entry's full text.
  const told = lines.map((l, n) => ({ l, n })).filter(({ l }) => l.kind === 'comment' || l.kind === 'work-note');
  for (const e of journal) {
    const at = snowTime(e.at);
    if (at === undefined) continue;
    // The whole note, with its line breaks, for the hover (the row shows one line).
    // Only when the line cuts it short: a note the line already shows whole has no hover (it only repeated the line).
    const full = e.text.trim();
    const one = e.text.replace(/\s+/g, ' ').trim();
    const head = one.slice(0, 60);
    const same = head ? told.find(({ l }) => l.text.includes(head)) : undefined;
    if (same) {
      if (full && !out[same.n]!.text.includes(one)) out[same.n] = { ...out[same.n]!, full };
      continue;
    }
    const who = mine.has(e.by.toLowerCase()) ? 'You' : e.by || 'Someone';
    const shown = snippet(e.text);
    out.push({ at, text: `${who} ${e.field === 'work_notes' ? 'added a work note' : 'commented'}: ${shown}`, ...(full && shown !== one ? { full } : {}) });
  }
  return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

/** The ghost actions that make sense for the record now (none when ServiceNow is not connected: there is nothing to write through). */
export function itsmActionsFor(rec: Pick<ItsmRecord, 'assignedToMe' | 'state'>, canWrite: boolean, bare = false): FocusAction[] {
  if (!canWrite) return [];
  const kind = stateKind(rec.state.label || rec.state.value);
  const over = kind === 'closed';
  const out: FocusAction[] = [];
  if (!over) out.push({ id: 'itsm-comment', label: ITSM_ACTION_LABEL.comment, title: 'Comment on the ticket: the caller sees it. Asks first.' }, { id: 'itsm-worknote', label: ITSM_ACTION_LABEL['work-note'], title: 'Add an internal work note. Asks first.' });
  if (!over && !rec.assignedToMe) out.push({ id: 'itsm-assign', label: ITSM_ACTION_LABEL.assign, title: 'Assign the ticket to you. Asks first.' });
  if (!over && kind !== 'resolved') out.push({ id: 'itsm-state', label: ITSM_ACTION_LABEL['set-state'], title: 'Move the ticket to a state the instance allows. Asks first.' }, { id: 'itsm-resolve', label: ITSM_ACTION_LABEL.resolve, title: 'Resolve the ticket with a resolution code and notes. Asks first.' });
  // Revert & Let Go where the shipped ticket focus has it, only for a bare ITSM ticket that is mine (one with a Jira counterpart has the shipped Jira one).
  if (bare && !over && rec.assignedToMe) out.push({ id: 'itsm-letgo', label: ITSM_ACTION_LABEL['let-go'], title: 'Puts the ticket back: you are unassigned and nobody holds it. Asks first.' });
  return out;
}

/**
 * PO mode is read-only on ITSM, so none of the write buttons above; an open ticket (not resolved, not closed) offers Create story: a PO
 * draft filled from the ticket, or the draft / Jira story already made from it (`story`), opened instead of a second one.
 */
export function itsmPoActionsFor(rec: Pick<ItsmRecord, 'state'>, story?: 'draft' | 'jira'): FocusAction[] {
  const kind = stateKind(rec.state.label || rec.state.value);
  if (kind === 'closed' || kind === 'resolved') return [];
  return [
    story
      ? { id: 'itsm-create-story', label: 'Open story', title: story === 'jira' ? 'Opens the Jira story made from this ticket.' : 'Opens the PO draft made from this ticket. Nothing is in Jira until you dispatch it.' }
      : { id: 'itsm-create-story', label: 'Create story', title: 'Opens a PO draft filled from this ticket (title, description, latest notes), linked to its number. Nothing goes to Jira until you dispatch it; nothing is written to ServiceNow.' },
  ];
}

/** A consent card as the shipped decision card: the question, the editable text, one button per choice, Cancel. Nothing is written until a button is pressed. */
export function cardDecision(card: ItsmCard): FocusDecision {
  const writing = card.phase === 'writing';
  // A card the person opened from an action button is blue (nothing is done yet; it is what they are starting), labelled by its action and
  // with its text box ready to type in. The lifecycle's own cards (routing, an approval, a progress note) wait on the person: they stay yellow.
  const own = (card.kind as string) in ITSM_ACTION_LABEL;
  const verb = card.choiceVerb ?? (card.kind === 'resolve' ? 'Resolve:' : 'Set to');
  const confirm: FocusAction[] = card.choices
    ? card.choices.map((c, n) => ({ id: 'itsm-confirm', label: `${verb} ${c.label}`, data: c.value, ...(n === 0 ? { primary: true } : {}), disabled: writing }))
    : [{ id: 'itsm-confirm', label: card.confirmLabel ?? (ITSM_CONFIRM_LABEL as Record<string, string>)[card.kind] ?? 'Confirm', primary: true, disabled: writing }];
  return {
    title: card.title,
    label: card.label ?? (own ? `${ITSM_ACTION_LABEL[card.kind as ItsmActionKind]} · nothing sent yet` : 'Needs you'),
    text: card.title,
    tone: own ? 'blue' : 'yellow',
    ...(card.text !== undefined ? { editor: { id: EDITOR_ID, key: card.id, text: card.text, label: card.textLabel ?? 'The text', ...(own ? { autofocus: true } : {}) } } : {}),
    foot: card.error ?? (writing ? 'Writing, then checking that it was applied…' : card.foot ?? 'Nothing is written until you press a button. The write is checked afterwards.'),
    buttons: [...confirm, { id: 'itsm-cancel', label: card.kind === 'publish' ? 'Not yet' : card.kind === 'progress' ? 'Not now' : 'Cancel', disabled: writing }, ...(card.kind === 'progress' ? [{ id: 'itsm-dismiss', label: "Don't post", disabled: writing }] : [])],
  };
}

export function itsmFocusInput(o: {
  rec: ItsmRecord;
  jira?: string;
  now: number;
  activity: readonly ItsmActivityLine[];
  journal: readonly SnowJournalEntry[];
  me: { userName: string; name: string };
  card?: ItsmCard;
  /** B4: the routing card (a decision, not a write), shown while the ticket waits for routing and no consent card is open. */
  routing?: FocusDecision;
  canWrite: boolean;
  /** PO mode: no write action and no consent card (each would write to ServiceNow); Create story instead. */
  readOnly?: boolean;
  /** A PO draft or a Jira story was already made from this ticket (Create story then opens it). */
  story?: 'draft' | 'jira';
}): ItsmFocusInput {
  const sla = slaCard(o.rec.sla, o.now);
  return {
    number: o.rec.number,
    className: o.rec.className,
    bare: !o.jira,
    ...(o.jira ? { jira: o.jira } : {}),
    ...(sla ? { sla } : {}),
    activity: itsmEvents(o.activity, o.journal, o.me),
    actions: o.readOnly ? itsmPoActionsFor(o.rec, o.story ?? (o.jira ? 'jira' : undefined)) : itsmActionsFor(o.rec, o.canWrite, !o.jira),
    ...(o.readOnly ? {} : o.card ? { decision: cardDecision(o.card) } : o.routing ? { decision: o.routing } : {}),
    ...(o.rec.url ? { url: o.rec.url } : {}),
  };
}
