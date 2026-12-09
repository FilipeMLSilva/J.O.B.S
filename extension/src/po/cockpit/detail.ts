// What the focus panel knows about one ticket or draft, read from Jira (one issue GET, plus its changelog when the item is a change by someone)
// and from J.O.B.S's own PO state. Pure over ports (a test passes fakes). `vscode`-free. Nothing here writes, and nothing here ever states an intent:
// "You validated it" is drawn only when a person's own validation is recorded (there is no such record until Create, S2), never inferred.
//
// What this does NOT know (a later stage builds it, and the panel draws nothing for it): the research run and its evidence (S5), the agent-written reading of
// a change (S5; `contextRows` states only facts the change itself carries), the template's own sections for tickets made in Create (S2: until then
// What / Why / Edge cases / ACCs are read from the description's headings when it has them, and What is the whole description when it has none).

import type { JiraPort } from '../../jira/types.js';
import { DONE_RE } from '../../queue/states.js';
import { fieldText } from '../../live/acceptanceField.js';
import { stripProvenanceMarker } from '../../provenance/marker.js';
import type { PoChange, PoChangePort, PoDraftPort, PoLifecycleConfig, PoStatePort } from '../actions/types.js';
import { parseEdgeLine } from '../create/model.js';
import { changesByOthers } from '../tracker/jira.js';
import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import type { TrackerItem, TrackerTone } from '../tracker/types.js';
import { agoLabel } from './render.js';
import { changeRows } from '../../research/po/changeRows.js';
import { LIFECYCLE_STAGES, type ChangeView, type PoDetail, type TimelineRow } from './types.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const time = (v: unknown): number => {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t : 0;
};
const person = (u: unknown): string => str(obj(u).displayName) || str(obj(u).name);

export interface DetailDeps {
  jira: Pick<JiraPort, 'issue'> & Partial<Pick<JiraPort, 'history'>>;
  state: Pick<PoStatePort, 'decisions' | 'activity'>;
  drafts: Pick<PoDraftPort, 'draft'>;
  changes: PoChangePort;
  lifecycle: () => PoLifecycleConfig;
  now: () => number;
  /** The PO's login and display name, to tell their own comments from others'. */
  me: () => { name: string; displayName: string };
  /** The ids of the site's Acceptance Criteria fields (read with the ticket, so the ACCs tab shows what Create wrote there). */
  acceptanceFields?: () => Promise<string[]>;
  /** The record of a ticket this window created from a draft (who validated its What and Why, how, when). */
  created?: (key: string) => { intentSource?: string; intentAt: number } | undefined;
  /** The statuses (lower case) of the watched boards' Ready columns: a ticket there is Ready. */
  readyStatuses?: () => ReadonlySet<string>;
}

export const DETAIL_FIELDS = ['summary', 'status', 'issuetype', 'labels', 'components', 'priority', 'reporter', 'description', 'comment', 'project', 'parent'] as const;

/**
 * The lifecycle stage: index into LIFECYCLE_STAGES, LIFECYCLE_STAGES.length = Ready (every stage done). Ready is the board's Ready column
 * (`readyStatuses`, lower case, PO's board mapping) or the Backlog ready mark; Refine by Devs is its label (status); anything else in Jira is Refined.
 */
export function lifecycleStage(labels: readonly string[], status: string, lc: PoLifecycleConfig, readyStatuses?: ReadonlySet<string>): number {
  const has = (name: string): boolean => !!name && (lc.mode === 'statuses' ? status.toLowerCase() === name.toLowerCase() : labels.some((l) => l.toLowerCase() === name.toLowerCase()));
  if (has(lc.refineByDevs)) return 1;
  if (has(lc.backlogReady) || readyStatuses?.has(status.trim().toLowerCase())) return LIFECYCLE_STAGES.length;
  return 2;
}

/** The sections of a description under headings (`## What`, `h2. Why`, `*Edge cases*`, `Acceptance criteria:`; the 2.2.2 layout's `## What changes` and `## Edge cases to settle in refinement` too). */
export function parseSections(text: string): Record<'what' | 'why' | 'edge' | 'accs', string> & { rest: string } {
  const out = { what: '', why: '', edge: '', accs: '', rest: '' };
  const head = /^\s*(?:#{1,6}\s*|h[1-6]\.\s*|\*{1,2})?(what|why|edge cases to settle in refinement|edge cases?|acceptance criteria|accs?)\s*\*{0,2}:?\s*\*{0,2}\s*$/i;
  let cur: keyof typeof out = 'rest';
  for (const line of text.split(/\r?\n/)) {
    const m = head.exec(line);
    if (m) {
      const w = m[1]!.toLowerCase();
      cur = w === 'what' ? 'what' : w === 'why' ? 'why' : w.startsWith('edge') ? 'edge' : 'accs';
      continue;
    }
    out[cur] += `${line}\n`;
  }
  for (const k of Object.keys(out) as (keyof typeof out)[]) out[k] = out[k].trim();
  return out;
}

/** How a created ticket's What and Why got their words, in the Why tab's "Source" row. Only a person's own: typed, accepted by them, or their chat message. */
const SOURCE_WORDS: Readonly<Record<string, string>> = { typed: 'Typed by you', 'accepted-suggestion': 'The agent\'s suggestion, accepted by you', 'chat-quote': 'Your own chat message, quoted', mixed: 'Typed by you, and a suggestion you accepted' };

const bullets = (s: string): string[] => s.split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-*#]+|\d+[.)])\s*/, '').trim()).filter(Boolean);

/** The facts a change carries, as rows. The agent's own reading arrives with research (S5); these say nothing that is not in the change. */
export function contextRows(c: PoChange, now: number, extra: { accs?: readonly string[]; validated?: { who: string; when: string } } = {}): ChangeView['found'] {
  if (extra.accs !== undefined || extra.validated !== undefined) return changeRows({ field: c.field, by: c.by, before: c.before, after: c.after, ...(extra.accs ? { accs: extra.accs } : {}), ...(extra.validated ? { validated: extra.validated } : {}) });
  const grew = c.after.length - c.before.length;
  const size = Math.abs(grew) <= 20 && c.before.length > 0 && Math.abs(grew) / c.before.length < 0.05 ? 'A few characters.' : `${Math.abs(grew)} characters ${grew >= 0 ? 'added' : 'removed'} (${c.before.length} became ${c.after.length}).`;
  return [
    { label: 'Changed', text: `${c.by} · ${agoLabel(c.at, now)} ago · the ${c.field}.` },
    { label: 'Size', text: size },
    // No "Intent" row: it says nothing a person could not read from the change itself, and only the research engine (S5) can judge what the change does to What and Why.
    // The row comes back when it can (TODO-2.3.0 S1 follow-ups).
  ];
}

const firstLine = (s: string, max = 180): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** The sentence that asks: the last one ending in a question mark, else the whole comment's first line. */
export function questionOf(body: string): string {
  const parts = body.replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [];
  const asking = [...parts].reverse().find((p) => p.trim().endsWith('?'));
  return firstLine((asking ?? body).trim(), 140);
}

function statusTone(statusCategory: string, status: string): TrackerTone {
  if (DONE_RE.test(status) || /done/i.test(statusCategory)) return 'green';
  if (/progress|indeterminate/i.test(statusCategory)) return 'blue';
  return 'grey';
}

/** The detail of one tracker item; `undefined` when it cannot be read (Jira down, no such ticket). */
export async function readDetail(d: DetailDeps, item: TrackerItem): Promise<PoDetail | undefined> {
  const now = d.now();
  if (DRAFT_NUMBER_RE.test(item.key)) {
    const draft = d.drafts.draft(item.key);
    return {
      key: item.key,
      project: draft?.project ?? item.project,
      title: draft?.summary ?? item.title,
      status: 'Draft, not in Jira yet',
      labels: [],
      components: [],
      stage: 0,
      ...(draft?.description ? { what: draft.description } : {}),
      edge: [],
      accs: [],
      activity: d.state.activity(item.key, 8).reverse().map((a) => ({ when: agoLabel(a.at, now), who: 'You', text: a.text, tags: ['History'] })),
      decisions: d.state.decisions(item.key).map((x) => ({ when: agoLabel(x.at, now), text: x.text })),
      evidence: [],
    };
  }
  const acIds = await (d.acceptanceFields?.() ?? Promise.resolve([] as string[])).catch(() => [] as string[]);
  const raw = await d.jira.issue(item.key, [...DETAIL_FIELDS, ...acIds]).catch(() => undefined);
  if (!raw) return undefined;
  const f = obj(raw.fields);
  const acText = acIds.map((id) => fieldText(f[id]).trim()).find(Boolean) ?? '';
  const made = d.created?.(item.key);
  const me = d.me();
  const labels = arr(f.labels).map(str).filter(Boolean);
  const status = str(obj(f.status).name);
  // The description as Jira stores it (wiki, with the provenance footer): the footer is never content, and the wiki's backslash escapes (`\(`) are undone, so a mark written by Create reads back as it was.
  const text = stripProvenanceMarker(str(f.description)).replace(/\\([\][(){}*_+#!|`~^-])/g, '$1').trim();
  const sec = parseSections(text);
  const comments = arr(obj(f.comment).comments)
    .map((c) => {
      const o = obj(c);
      const by = person(o.author);
      return { by, mine: !!by && (by === me.displayName || str(obj(o.author).name).toLowerCase() === me.name.toLowerCase()), at: time(o.created), body: str(o.body) };
    })
    .sort((a, b) => b.at - a.at);
  const history = d.jira.history ? await d.jira.history(item.key).catch(() => undefined) : undefined;
  const changes = history ? changesByOthers(history, item.key, me, 0) : [];
  const wanted = item.decision?.kind === 'po-change' ? item.decision.id.split(':').slice(2).join(':') : undefined;
  const change = wanted ? (changes.find((c) => c.id === wanted) ?? (await d.changes.get(item.key, wanted))) : undefined;
  const lastTheirs = comments.find((c) => !c.mine);
  const lc = d.lifecycle();
  const activity: TimelineRow[] = [
    ...comments.slice(0, 8).map((c) => ({ at: c.at, row: { when: agoLabel(c.at, now), who: c.by || 'Someone', text: firstLine(c.body), tags: ['Comment'], ...(firstLine(c.body) !== c.body.trim() ? { full: c.body.trim() } : {}) } as TimelineRow })),
    ...changes.slice(0, 6).map((c) => ({ at: c.at, row: { when: agoLabel(c.at, now), who: c.by, text: `Changed the ${c.field}.`, tags: ['Change'], ...(c.before !== c.after ? { change: { field: c.field, before: c.before, after: c.after } } : {}) } as TimelineRow })),
    ...d.state.activity(item.key, 6).map((a) => ({ at: a.at, row: { when: agoLabel(a.at, now), who: 'You', text: a.text, tags: ['History'] } as TimelineRow })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 12)
    .map((x) => x.row);
  const parent = obj(f.parent);
  return {
    key: item.key,
    project: str(obj(f.project).key) || item.project,
    ...(str(obj(f.project).name) ? { projectName: str(obj(f.project).name) } : {}),
    title: str(f.summary) || item.title,
    ...(str(obj(f.issuetype).name) ? { issueType: str(obj(f.issuetype).name) } : {}),
    ...(status ? { status, statusTone: statusTone(str(obj(obj(f.status).statusCategory).key), status) } : {}),
    ...(str(parent.key) ? { epic: `${str(parent.key)}${str(obj(parent.fields).summary) ? ` ${str(obj(parent.fields).summary)}` : ''}` } : {}),
    ...(person(f.reporter) ? { person: person(f.reporter), personRole: 'Reporter' } : {}),
    labels,
    components: arr(f.components).map((c) => str(obj(c).name)).filter(Boolean),
    ...(str(obj(f.priority).name) ? { priority: str(obj(f.priority).name) } : {}),
    stage: lifecycleStage(labels, status, lc, d.readyStatuses?.()),
    what: sec.what || (sec.why || sec.edge || sec.accs ? sec.rest : text.trim()) || undefined,
    rawDescription: stripProvenanceMarker(str(f.description)),
    ...(sec.why ? { why: sec.why } : {}),
    ...(made ? { intent: { who: me.displayName || 'You', when: `${agoLabel(made.intentAt, now)} ago`, source: SOURCE_WORDS[made.intentSource ?? 'typed'] ?? 'Written by you', ...(made.intentSource === 'accepted-suggestion' || made.intentSource === 'mixed' ? { improved: true } : {}) } } : {}),
    edge: bullets(sec.edge).map((t) => ({ ...parseEdgeLine(t), })),
    accs: bullets(acText || sec.accs),
    activity,
    decisions: d.state.decisions(item.key).map((x) => ({ when: agoLabel(x.at, now), text: x.text })),
    evidence: [],
    ...(lastTheirs && item.group === 'needs-you' && !change ? { question: { text: questionOf(lastTheirs.body), waiting: `${lastTheirs.by} is waiting · ${agoLabel(lastTheirs.at, now)}`, suggestions: [] } } : {}),
    ...(change
      ? {
          change: {
            changeId: change.id,
            by: change.by,
            ago: agoLabel(change.at, now),
            field: change.field,
            headline: `${change.by} changed the ${change.field}`,
            found: contextRows(change, now, { accs: bullets(acText || sec.accs), ...(made ? { validated: { who: me.displayName || 'You', when: `${agoLabel(made.intentAt, now)} ago` } } : {}) }),
            before: firstLine(change.before, 400),
            after: firstLine(change.after, 400),
          },
        }
      : {}),
  } as PoDetail;
}
