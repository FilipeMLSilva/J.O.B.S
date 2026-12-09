// Invented data for the PO cockpit's tests and the UI harness: the projects, people and tickets of the design frames (canvas-v23 `w-overview`,
// `w-focus-*`). Never imported by the product (wire.ts reads the real sources); `vscode`-free. The people are the design's: A. Lovelace, G. Hopper, K. Johnson.

import { PoEventBus } from '../actions/bus.js';
import { poRig, type PoRig } from '../actions/fakes.js';
import type { PoRefreshResult } from '../refresh.js';
import { pillOfKind } from '../tracker/pill.js';
import type { TrackerItem, TrackerKind, TrackerView } from '../tracker/types.js';
import type { ProjectsRead } from './counts.js';
import { PoSurface, type PoSurfacePorts } from './surface.js';
import type { PoDetail } from './types.js';
import type { ProjectLists } from '../actions/types.js';

export const DEMO_NOW = Date.parse('2026-11-04T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const DEMO_PROJECTS = ['SHOP', 'BILL', 'MOB', 'OPS', 'DATA', 'WEB'] as const;

let seq = 0;
function mk(group: TrackerItem['group'], kind: TrackerKind, key: string, title: string, detail: string, ago: number, extra: Partial<TrackerItem> = {}, rank?: number): TrackerItem {
  const project = key.startsWith('Ticket') || key.startsWith('Batch') ? (extra.project ?? 'SHOP') : key.replace(/-\d+$/, '');
  return {
    id: `${group}:${key}`,
    group,
    kind,
    key,
    project,
    title,
    ...pillOfKind(kind, rank),
    detail,
    priority: rank ?? 0.5 + seq++ * 0.001,
    since: DEMO_NOW - ago,
    updatedAt: DEMO_NOW - ago,
    ...extra,
  };
}

export function demoTracker(): TrackerView {
  seq = 0;
  const needsYou = [
    mk('needs-you', 'blocked', 'OPS-2', 'Backup job fails on Sundays', 'Waiting on infra access · 3 d', 3 * DAY),
    mk('needs-you', 'refused-create', 'Ticket #7', 'Statement footer text', 'Jira refused the create · 6 m', 6 * MIN, { project: 'BILL' }),
    mk('needs-you', 'pending', 'SHOP-41', 'Refund window for guest orders', 'QA moved it to Pending · 2 m', 2 * MIN),
    mk('needs-you', 'developer-question', 'BILL-14', 'Invoice rounding on part payments', 'G. Hopper asks · 9 m', 9 * MIN),
    mk('needs-you', 'flag', 'SHOP-52', 'Docs and code disagree on refunds', 'Flag from research · 14 m', 14 * MIN),
    mk('needs-you', 'comment', 'SHOP-38', 'Two new comments on export format', 'A. Lovelace, G. Hopper · 32 m', 32 * MIN),
    mk('needs-you', 'gap', 'Ticket #8', 'Keep the basket after the guest signs in?', 'Gap 1 of 2 in the draft · 41 m', 41 * MIN, { project: 'SHOP' }),
    mk('needs-you', 'changed', 'SHOP-33', 'Gift message limit', 'G. Hopper edited the description · 1 h', HOUR),
    mk('needs-you', 'comment', 'BILL-9', 'Credit note layout', 'A. Lovelace commented · 1 h', HOUR),
    mk('needs-you', 'priority-changed', 'MOB-7', 'Offline order history', 'K. Johnson set priority to High · 2 h', 2 * HOUR),
    mk('needs-you', 'stale', 'SHOP-61', 'Order lookup times out', '8 days untouched · 8 d', 8 * DAY),
  ];
  const running = [
    mk('running', 'creating-batch', 'Batch #3', 'Creating - Batch #3 (12)', 'SHOP · item 5 of 12', 5 * MIN, { project: 'SHOP' }),
    mk('running', 'researching', 'SHOP-47', 'Postcode check before payment', 'Researching before answering · 2 m', 2 * MIN),
    mk('running', 'drafting', 'BILL-22', 'Late fee wording', 'Drafting a reply to G. Hopper · 4 m', 4 * MIN),
    mk('running', 'creating-ticket', 'Ticket #9', 'Creating - Ticket #9', 'MOB · in chat', 8 * MIN, { project: 'MOB' }),
    mk('running', 'drafting', 'Ticket #10', 'Credit note PDF export', 'BILL · proposal · agent drafting', 9 * MIN, { project: 'BILL' }),
  ];
  const watching = [
    mk('watching', 'watching', 'SHOP-70', 'Returns policy page copy', 'Updated 1 h', HOUR, {}, 0),
    mk('watching', 'watching', 'BILL-31', 'Statement export to CSV', 'Updated 3 h', 3 * HOUR, {}, 0),
    mk('watching', 'watching', 'MOB-14', 'Push notification opt-in', 'Updated 1 d', DAY, {}, 0.25),
    mk('watching', 'watching', 'WEB-8', 'Cookie banner wording', 'Updated 2 d', 2 * DAY, {}, 0.25),
    mk('watching', 'watching', 'DATA-5', 'Nightly sales rollup', 'Updated 2 d', 2 * DAY, {}, 0.5),
    mk('watching', 'watching', 'OPS-9', 'Rotate the staging keys', 'Updated 4 d', 4 * DAY, {}, 1),
  ];
  // The rest of the 41 (the tracker draws six and "35 more"): low-priority tickets, least recently touched last.
  for (let n = 0; n < 35; n++) {
    const project = DEMO_PROJECTS[n % DEMO_PROJECTS.length]!;
    watching.push(mk('watching', 'watching', `${project}-${100 + n}`, `Backlog item ${n + 1}`, `Updated ${5 + n} d`, (5 + n) * DAY, {}, 1));
  }
  return { needsYou, running, watching, needYouCount: needsYou.length, watchingCount: watching.length, needsSetup: false };
}

export function demoCounts(): ProjectsRead {
  const c = (backlog: number, ready: number, inProgress: number, inReview: number, done: number) => ({ backlog, ready, inProgress, inReview, done });
  return {
    counts: { SHOP: c(14, 3, 2, 1, 38), BILL: c(9, 2, 1, 1, 21), MOB: c(11, 1, 1, 0, 17), OPS: c(6, 0, 0, 1, 12), DATA: c(8, 2, 1, 0, 9), WEB: c(12, 1, 2, 1, 26) },
    names: { SHOP: 'checkout', BILL: 'billing', MOB: 'mobile app', OPS: 'internal tools', DATA: 'data platform', WEB: 'marketing site' },
    at: DEMO_NOW - MIN,
    failed: {},
  };
}

/** The developer question on BILL-14 (frame `w-focus-reply`). */
export function demoQuestionDetail(): PoDetail {
  return {
    key: 'BILL-14',
    project: 'BILL',
    projectName: 'Billing',
    title: 'Invoice rounding on part payments',
    issueType: 'Story',
    status: 'Selected for refinement',
    statusTone: 'blue',
    epic: 'BILL-3 Payments',
    person: 'A. Lovelace',
    personRole: 'Reporter',
    labels: ['billing', 'rounding'],
    components: ['Billing service'],
    stage: 2,
    what: 'Each part payment shows its own rounded amount on the invoice, and the invoice total stays the sum of the charges.',
    edge: [{ text: 'A part payment of a single line shows the rounded line amount.', state: 'settled' }, { text: 'VAT per line is rounded before the total.', state: 'settled' }],
    accs: ['Given an invoice paid in two parts, when each part is rounded to two decimals, then the parts add up to the invoice total.', 'Given a part payment of a single line, when it is shown, then the amount is the rounded line amount.', 'Given VAT per line, when the invoice is issued, then VAT is rounded per line before the total.'],
    activity: [
      { when: '9 m', who: 'G. Hopper', text: 'Round each line, or only the total? Part payments split one invoice across two charges.', tags: ['Comment', 'New'], tone: 'yellow' },
      { when: '1 h', who: 'A. Lovelace', text: 'Finance wants the cents to add up to the invoice total.', tags: ['Comment'] },
      { when: '1 d', who: 'A. Lovelace', text: 'Added the label rounding.', tags: ['Change'] },
      { when: '3 d', who: 'J.O.B.S', text: 'Moved to Selected for refinement.', tags: ['History'] },
    ],
    decisions: [{ when: '3 d', text: 'Rounding stays on the invoice.' }, { when: '1 d', text: 'Finance owns the cents.' }],
    evidence: [{ ref: '1', text: 'billing/src/invoice.ts:112 · each charge is rounded when it is built.' }, { ref: '2', text: 'docs/billing.md:20 · “Each line is rounded to two decimals.”' }],
    question: { text: 'Round each line, or only the total?', waiting: 'G. Hopper is waiting · 9 m. Evidence 2 says each line.', suggestions: ['Round each line', 'Only the total'], draft: 'Round each line. The two charges then add up to the invoice total.' },
    impact: 'Rounding each line changes what the customer sees on both charges; the invoice total stays the same.',
  };
}

/** The change by someone on SHOP-33 (frame `w-focus-change`). */
export function demoChangeDetail(): PoDetail {
  return {
    key: 'SHOP-33',
    project: 'SHOP',
    projectName: 'Checkout',
    title: 'Gift message limit',
    issueType: 'Story',
    status: 'Ready to Do',
    statusTone: 'green',
    epic: 'SHOP-9 Guest checkout',
    person: 'A. Lovelace',
    personRole: 'Reporter',
    labels: ['gift'],
    components: ['Checkout'],
    stage: 4, // Ready is the last of four stages
    what: 'As a shopper I want a gift message of up to 200 characters so that the label fits on the parcel.',
    edge: [{ text: 'A message with an emoji counts its characters, not its bytes.', state: 'settled' }],
    accs: ['A gift message of 200 characters is accepted.', 'A message of 201 characters is refused with the limit stated.', 'The label prints the whole message.'],
    activity: [{ when: '1 h', who: 'G. Hopper', text: 'Changed the description.', tags: ['Change', 'New'], tone: 'yellow' }],
    decisions: [],
    evidence: [{ ref: '1', text: 'The parcel label fits 200 characters.' }],
    change: {
      changeId: '10042-0',
      by: 'G. Hopper',
      ago: '1 h',
      field: 'description',
      headline: 'G. Hopper changed the limit from 140 to 200 characters',
      found: [
        { label: 'History', text: 'The limit was 140 characters since the first draft (3 Oct, your intent). No other change since.' },
        { label: 'Changed', text: 'G. Hopper · 1 h ago · the What text: 140 became 200 characters. One line, nothing else touched.' },
        { label: 'Size', text: 'Not minor: testers check a different number, and the parcel label fits 200 (Evidence 1).' },
        { label: 'ACCs', text: 'Criterion 2 still says 140 characters. Approving leaves them out of step.' },
        { label: 'Intent', text: 'The Why still holds: the label fits 200. The What now differs from the text you validated, so it needs your OK.' },
      ],
      before: 'I want a gift message of up to 140 characters',
      after: 'I want a gift message of up to 200 characters',
      caution: 'Acceptance criterion 2 (ACCs tab) still says 140 characters.',
    },
  };
}

/** The researching ticket SHOP-47 (frame `w-focus-agent`). */
export function demoResearchDetail(): PoDetail {
  return {
    key: 'SHOP-47',
    project: 'SHOP',
    projectName: 'Checkout',
    title: 'Postcode check before payment',
    issueType: 'Story',
    status: 'Backlog',
    epic: 'SHOP-9 Guest checkout',
    person: 'A. Lovelace',
    personRole: 'Asked by',
    labels: [],
    components: ['Checkout'],
    stage: 2,
    edge: [],
    accs: [],
    activity: [{ when: '2 m', who: 'J.O.B.S', text: 'Started reading before answering.', tags: ['History'] }],
    decisions: [],
    evidence: [
      { ref: '1', text: 'shop-web/src/checkout/address.ts:48 · The postcode format is checked on submit of the payment page only.' },
      { ref: '2', text: 'docs/checkout.md:31 · “The address is validated before payment.”' },
      { ref: '3', text: 'SHOP-30 · Validate the postcode field is in dev, not merged.' },
    ],
    impact: 'Until this finishes, A. Lovelace does not know if the address is checked before payment. If the docs and the code disagree, you get a Flag.',
    research: {
      looking: 'where the postcode is checked before the payment step',
      where: 'now in Confluence, 4 of 5 places',
      asker: 'A. Lovelace',
      question: 'Do we validate the postcode before the payment step, or only on the payment page?',
      caution: 'Docs and code disagree so far. If that holds, a Flag will be raised for you.',
      places: [
        { label: 'Code history', detail: 'git log and blame on address.ts · the check came with SHOP-30, not merged', state: 'done' },
        { label: 'Codebase', detail: 'shop-web/src/checkout/address.ts:48 · checked on submit of the payment page only', state: 'done' },
        { label: 'Repo docs', detail: 'docs/checkout.md:31 · says the address is validated before payment', state: 'done' },
        { label: 'Confluence', detail: 'Checkout rules v5 · reading now', state: 'now' },
        { label: 'Jira', detail: 'tickets that touch the address step · next', state: 'next' },
      ],
    },
  };
}

/** A ticket in Watching: nothing is asked of the PO. */
export function demoWatchingDetail(): PoDetail {
  return { key: 'SHOP-70', project: 'SHOP', projectName: 'Checkout', title: 'Returns policy page copy', issueType: 'Task', status: 'Backlog', labels: ['returns', 'copy'], components: ['Content'], priority: 'Highest', person: 'K. Johnson', personRole: 'Reporter', stage: 1, what: 'The returns page repeats the 30-day window in two places; say it once.', edge: [], accs: [], activity: [{ when: '1 h', who: 'K. Johnson', text: 'Raised the priority to Highest.', tags: ['Change'] }], decisions: [], evidence: [] };
}

/** The Classification lists of the invented projects (what a Jira ticket's in-page pickers offer). */
export function demoLists(project: string): ProjectLists {
  const p = project.toUpperCase();
  return {
    priorities: ['Highest', 'High', 'Medium', 'Low'],
    epics: [
      { key: `${p}-9`, summary: 'Guest checkout' },
      { key: `${p}-5`, summary: 'Order exports' },
    ],
    labels: ['copy', 'returns', 'guest', 'ux'],
    components: ['Basket', 'Content', 'Pricing'],
    problems: [],
  };
}

export const DEMO_DETAILS: Readonly<Record<string, () => PoDetail>> = { 'BILL-14': demoQuestionDetail, 'SHOP-33': demoChangeDetail, 'SHOP-47': demoResearchDetail, 'SHOP-70': demoWatchingDetail };

export interface DemoSurface {
  surface: PoSurface;
  rig: PoRig;
  bus: PoEventBus;
  /** What the person was asked (the modal's text), and what they answer next. */
  asked: string[];
  answer: { yes: boolean };
  redraws: { n: number };
  reads: { refresh: number; detail: string[]; counts: { projects: string[]; force: boolean }[] };
  view: { current: TrackerView };
}

/** The surface over the S0 fakes (a registry on a recording writer) and the invented tracker. `over` replaces any port. */
export function demoSurface(over: Partial<PoSurfacePorts> = {}, mode: 'po' | 'dev' = 'po'): DemoSurface {
  const rig = poRig({ mode });
  const bus = new PoEventBus();
  const asked: string[] = [];
  const answer = { yes: true };
  const redraws = { n: 0 };
  const reads: DemoSurface['reads'] = { refresh: 0, detail: [], counts: [] };
  const view = { current: demoTracker() };
  const ports: PoSurfacePorts = {
    registry: rig.registry,
    confirm: async (t) => (asked.push(t), answer.yes),
    refresh: async (): Promise<PoRefreshResult<TrackerView>> => (reads.refresh++, { ran: true, view: view.current }),
    view: () => view.current,
    detail: async (item) => (reads.detail.push(item.key), DEMO_DETAILS[item.key]?.()),
    counts: async (projects, force) => (reads.counts.push({ projects: [...projects], force }), demoCounts()),
    projects: () => [...DEMO_PROJECTS],
    events: bus,
    isCollapsed: (g) => collapsed[g],
    setCollapsed: (g, c) => void (collapsed[g] = c),
    focused: () => true,
    now: () => DEMO_NOW,
    changed: () => void redraws.n++,
    classifyLists: { read: async (p) => demoLists(p), peek: (p) => demoLists(p) },
    ...over,
  };
  const collapsed = { 'needs-you': false, running: false, watching: true };
  return { surface: new PoSurface(ports), rig, bus, asked, answer, redraws, reads, view };
}
