// PO mode reads ITSM and never writes to it ("the PO has only read-only permissions on ITSM"). What a PO may do from an open ITSM ticket
// is Create story: a PO draft (po/create) filled from the ticket, linked to its number; nothing goes to Jira until the PO dispatches the draft through
// the existing flow. This file is the ITSM half, pure: the refusal the host and the panel give a write in PO mode, the seed of the draft (title, What,
// Why from the ticket's text, capped and cleaned like the other ITSM text), and the link store's catch-up once a draft became a Jira ticket.
// Free of `vscode`.

import type { SnowJournalEntry } from '../servicenow/types.js';
import type { ItsmLinks } from './links.js';
import { spendIn } from './spendGuard.js';

/** The one line a write on ITSM gets in PO mode (the buttons are not offered; this is the defence behind them). */
export const PO_ITSM_READ_ONLY = 'ITSM is read-only in PO mode: nothing was written to ServiceNow. Switch to Dev mode to comment, assign, change the state or resolve.';

/** What a PO draft is started with, from an ITSM ticket. The PO store turns `title` into a valid one (letters, digits, spaces, hyphens). */
export interface ItsmStorySeed {
  /** The ITSM number the draft is made from (`INC0012345`): the draft's link. */
  itsm: string;
  title: string;
  what: string;
  why: string;
  /** The Jira project the ticket's assignment group maps to (`jobs.itsm.mapping`), offered first when several PO projects could take it. */
  project?: string;
}

/** What the seed is made of: the ticket context (itsm/context.ts) or, without one, the polled record and the detail the focus read. */
export interface ItsmStorySource {
  number: string;
  className: string;
  shortDescription: string;
  description: string;
  caller?: string;
  group?: string;
  priority?: string;
  impact?: string;
  urgency?: string;
  service?: string;
  url?: string;
  /** Newest first, as ServiceNow gives it. */
  journal: readonly SnowJournalEntry[];
}

const DESCRIPTION_CHARS = 1500;
const NOTE_CHARS = 300;
const NOTES = 3;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const MARKER = /\n*(?:-{2,}\n)?_?Written by J\.O\.B\.S — run [A-Za-z0-9_.-]{1,64}_?\s*/g;

/** ServiceNow text as a draft may carry it: no control characters, no J.O.B.S provenance footer, tidy blank lines, at most `max` characters. */
export function tidyItsmText(s: string, max: number): string {
  const t = s.replace(/\r\n?/g, '\n').replace(CONTROL, '').replace(MARKER, '\n').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** The draft's seed: the short description as the title, the description and the latest notes as What, where it comes from (the caller, the impact) as Why. */
export function storySeed(src: ItsmStorySource, project?: string): ItsmStorySeed {
  const n = src.number.toUpperCase();
  const short = tidyItsmText(src.shortDescription, 200);
  const desc = tidyItsmText(src.description, DESCRIPTION_CHARS);
  // Text that names spend or budget would make the dispatch refuse (the hardline of every write): it is left out of the draft, said so.
  const descOk = desc && !spendIn(desc) ? desc : '';
  const notes = src.journal
    .filter((e) => e.text.trim() && !spendIn(e.text))
    .slice(0, NOTES)
    .map((e) => `- ${e.at ? `${e.at} UTC, ` : ''}${tidyItsmText(e.by, 60) || 'someone'} (${e.field === 'work_notes' ? 'work note' : 'comment'}): ${tidyItsmText(e.text, NOTE_CHARS).replace(/\n+/g, ' ')}`);
  const what = [
    descOk && descOk !== short ? descOk : short,
    desc && !descOk ? '(The description of the ITSM ticket is left out: it mentions spend or budget.)' : '',
    notes.length ? `Latest notes on ${n}:\n${notes.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const facts = [src.priority && `Priority: ${tidyItsmText(src.priority, 60)}`, src.impact && `Impact: ${tidyItsmText(src.impact, 60)}`, src.urgency && `Urgency: ${tidyItsmText(src.urgency, 60)}`, src.service && `Service: ${tidyItsmText(src.service, 80)}`, src.group && `Group: ${tidyItsmText(src.group, 80)}`].filter(Boolean) as string[];
  const caller = src.caller ? tidyItsmText(src.caller, 80) : '';
  const why = [
    `Raised in ${tidyItsmText(src.className, 40) || 'ITSM ticket'} ${n}${caller ? ` by ${caller}` : ''}: "${short}".`,
    facts.length ? facts.join(' · ') : '',
    src.url && /^https?:\/\//.test(src.url) ? `ITSM ticket: ${src.url}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return { itsm: n, title: short, what, why, ...(project ? { project: project.toUpperCase() } : {}) };
}

/**
 * The drafts that became Jira tickets carry their ITSM number: the link store learns the pair (once), so the ITSM item shows its Jira counterpart.
 * A link that already names another Jira ticket is left as it is. Returns the numbers newly linked.
 */
export function syncStoryLinks(drafts: readonly { itsm?: string; createdKey?: string; status?: string }[], links: Pick<ItsmLinks, 'get' | 'set'>): string[] {
  const out: string[] = [];
  for (const d of drafts) {
    if (!d.itsm || !d.createdKey || (d.status !== undefined && d.status !== 'created')) continue;
    if (links.get(d.itsm)?.jira) continue;
    try {
      links.set(d.itsm, { jira: d.createdKey });
      out.push(d.itsm.toUpperCase());
    } catch {
      // not an ITSM number or not a Jira key: nothing to link
    }
  }
  return out;
}
