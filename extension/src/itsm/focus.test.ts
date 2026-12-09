// An ITSM item in the SHIPPED ticket focus (Board A: bare ITSM ticket; Board B: with its Jira counterpart). The rules under test:
// the header key and meta, the one button with ITSM labels (Triage, never Start), ServiceNow instead of Jira, no Refine in PO mode, the note line,
// the story card, the SLA card instead of the acceptance criteria, the Activity card with the ghost actions, the consent card as the shipped
// decision card, the counterpart focus (Jira key first in the meta, ServiceNow + Jira, the note says Dev - <JIRA-KEY>).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceTag } from '../acceptance/extract.js';
import type { TicketStory } from '../acceptance/story.js';
import { buildFocus, renderFocus, type FocusModel } from '../cockpit/focus.js';
import { itsmStartView } from './startControl.js';
import { ItsmActions, type ItsmCard } from './actions.js';
import { cardDecision, itsmEvents, itsmFocusInput, itsmStory } from './focusInput.js';
import { rankRoutes, routingDecision } from './routing.js';
import { buildQueue, type TicketInput } from '../queue/states.js';
import type { ItsmActivityLine } from './activity.js';
import type { ItsmRecord, ItsmSla } from './types.js';

const NOW = new Date(2026, 10, 16, 14, 30).getTime();
const at = (h: number, m: number): number => new Date(2026, 10, 16, h, m).getTime();
const slas: ItsmSla[] = [
  { name: 'Resolution 4h', percentage: 82, breached: false, plannedEnd: at(15, 8), stage: 'in_progress' },
  { name: 'Response 30m', percentage: 100, breached: false, plannedEnd: at(12, 10), endedAt: at(11, 52), stage: 'achieved' },
];
const rec = (o: Partial<ItsmRecord> = {}): ItsmRecord => ({
  sysId: 'a'.repeat(32), number: 'INC0012345', table: 'incident', className: 'Incident', shortDescription: 'Checkout times out for some EU cards',
  state: { value: '2', label: 'In Progress' }, group: { sysId: 'g', name: 'Payments' }, assignee: { sysId: 'me', name: 'alice-dev' }, assignedToMe: true, inMyGroup: true,
  watching: false, openedByMe: false, updatedAt: '', modCount: 1, sla: slas, url: 'https://itsm.example.test/incident.do?sys_id=a', ...o,
});
const ME = { userName: 'alice', name: 'alice-dev' };
const LOG: ItsmActivityLine[] = [{ at: at(14, 10), kind: 'comment', text: 'Bob commented on INC0012345: Customer says it still fails' }, { at: at(13, 0), kind: 'triage', text: 'Triage started' }];

function itemOf(r: ItsmRecord, link?: { jira?: string }, tickets: TicketInput[] = []) {
  const q = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, tickets, itsm: { records: [r], ...(link ? { links: { [r.number]: link } } : {}) } });
  return q.items.find((i) => i.id === `itsm:${r.number}`)!;
}

function bare(o: { rec?: ItsmRecord; phase?: 'assign' | 'start' | 'started'; card?: ItsmCard; canWrite?: boolean } = {}): { m: FocusModel; html: string } {
  const r = o.rec ?? rec();
  const m = buildFocus({
    item: itemOf(r),
    now: NOW,
    story: itsmStory(r, 'Card payments from Ireland and the country time out at checkout after 30 s.', NOW),
    start: itsmStartView(o.phase ?? 'start'),
    itsm: itsmFocusInput({ rec: r, now: NOW, activity: LOG, journal: [], me: ME, ...(o.card ? { card: o.card } : {}), canWrite: o.canWrite ?? true }),
  });
  return { m, html: renderFocus(m) };
}

const jiraStory = (): TicketStory => ({
  key: 'ABC-135', summary: 'Invoice totals round the wrong way', type: 'Bug', status: 'In Progress', reporter: 'alice-dev', assignee: 'alice-dev',
  description: 'From INC0012345 (Triage: defect in billing-svc).', url: 'https://jira.example.test/browse/ABC-135',
  criteria: { key: 'ABC-135', empty: false, source: 'field', tag: sourceTag('field', 'Acceptance Criteria'), confidence: 1, confidenceLevel: 'high', headline: '2 criteria', rows: [{ id: 'c1', text: 'Invoice totals round half-even', questions: [] }], generalQuestions: [], looked: [], actions: { propose: false, needsConfirmation: false } },
  beforeYouStart: [],
});

function withJira(): { m: FocusModel; html: string } {
  const r = rec({ number: 'INC0012401', shortDescription: 'Invoice totals round the wrong way' });
  const item = itemOf(r, { jira: 'ABC-135' }, [{ key: 'ABC-135', summary: 'Invoice totals round the wrong way', status: 'In Progress', assignee: 'alice-dev' }]);
  const m = buildFocus({
    item,
    now: NOW,
    story: jiraStory(),
    start: { phase: 'start', label: 'Start', disabled: false, steps: 1 },
    itsm: itsmFocusInput({ rec: r, jira: 'ABC-135', now: NOW, activity: LOG, journal: [], me: ME, canWrite: true }),
  });
  return { m, html: renderFocus(m) };
}

// ---- Board A: a bare ITSM ticket ---------------------------------------------------------------------------------------------

test('header: the ITSM number is the key; the meta is "<group> · <class> · <state> · <assignee>"', () => {
  const { m, html } = bare();
  assert.equal(m.key, 'INC0012345');
  assert.equal(m.head.meta, 'Payments · Incident · In Progress · alice-dev');
  assert.match(html, /<span class="mono key">INC0012345<\/span><span class="lbl">Payments · Incident · In Progress · alice-dev<\/span>/);
});

test('the ONE button reads Triage (never Start) in the shipped control, and Assign to me before the ticket is anyone\'s', () => {
  const html = bare().html;
  assert.match(html, /<button type="button" class="start start"[^>]*data-act="start-click" data-phase="start"><span class="lab">Triage<\/span>/);
  assert.doesNotMatch(html, /<span class="lab">Start<\/span>/);
  const unassigned = bare({ rec: rec({ assignee: undefined, assignedToMe: false }), phase: 'assign' }).html;
  assert.match(unassigned, /data-phase="assign"><span class="lab">Assign to me<\/span>/);
});

test('the note line says what the two clicks do and names the chat "ITSM - <number>"', () => {
  const html = bare().html;
  assert.match(html, /<p class="note2">One button, two clicks in the same place: Assign to me, then Triage\. Triage opens <span class="mono">ITSM - INC0012345<\/span> beside this screen and triages it: the ticket, its journal, the code and related Jira\./);
  assert.doesNotMatch(html, /Dev - INC0012345/);
});

// B2b drew no Revert & Let Go here. Now the ITSM one is offered (it unassigns, behind a consent card); the shipped JIRA one (revert-letgo) is still not.
test('header buttons: ServiceNow instead of Jira; no Refine in PO mode, no Jira Revert & Let Go (the ITSM Let Go sits under the tabs)', () => {
  const { m, html } = bare();
  assert.deepEqual(m.actions.map((a) => a.id), ['open-itsm', 'chat-open']);
  assert.match(html, /data-act="open-itsm"[^>]*>ServiceNow<\/button>/);
  assert.doesNotMatch(html, /Refine in PO mode|data-act="open-jira"|data-act="revert-letgo"|data-act="refine-po"|data-act="refine-dev"/);
  assert.match(html, /<p class="row-actions">[\s\S]*data-act="itsm-letgo"[^>]*>Revert &amp; Let Go<\/button>/);
});

test('story card: the short description and the description', () => {
  const html = bare().html;
  assert.match(html, /<section class="card story"><span class="lbl">Story<\/span><div class="desc note md ticket-text"><p>Checkout times out for some EU cards<\/p><p>Card payments from Ireland and the country time out/);
});

test('the SLA card stands where the acceptance criteria stand: Resolution, 82% · 38 min left · due 15:08, the response clock muted, ticks at 50% and 75%, the rule', () => {
  const html = bare().html;
  assert.doesNotMatch(html, /Acceptance criteria|No acceptance criteria/);
  assert.match(html, /<section class="card slacard"><p class="lbl">SLA<\/p><div class="sla tone-red">/);
  assert.match(html, /<span>Resolution<\/span><span class="mono tl">82% · 38 min left · due 15:08<\/span><span class="lbl">Response met at 11:52<\/span>/);
  assert.match(html, /<div class="slam" aria-hidden="true"><i style="width: 82%"><\/i><b style="left: 50%"><\/b><b style="left: 75%"><\/b><\/div>/);
  assert.match(html, /<p class="muted small">Yellow from 50%, red from 75% or breached\. On hold pauses it\.<\/p>/);
});

test('the SLA card takes the SLA tone: grey, yellow, red', () => {
  const tone = (pct: number): string => /class="sla (tone-\w+)"/.exec(bare({ rec: rec({ sla: [{ ...slas[0]!, percentage: pct }] }) }).html)![1]!;
  assert.deepEqual([30, 55, 90].map(tone), ['tone-grey', 'tone-yellow', 'tone-red']);
});

test('the Activity card holds the ticket log (newest first) and the ghost actions under it', () => {
  const html = bare().html;
  assert.match(html, /<nav class="tabs" role="tablist"><button type="button" role="tab" class="tab on" aria-selected="true" data-act="tab" data-data="activity">Activity<\/button><\/nav>/);
  assert.ok(html.indexOf('Bob commented on INC0012345') < html.indexOf('Triage started'), 'newest first');
  for (const id of ['itsm-comment', 'itsm-worknote', 'itsm-state', 'itsm-resolve']) assert.match(html, new RegExp(`class="act ghost" data-act="${id}"`));
  assert.doesNotMatch(html, /data-act="itsm-assign"/, 'it is mine already');
  assert.match(bare({ rec: rec({ assignee: undefined, assignedToMe: false }) }).html, /data-act="itsm-assign"/);
});

test('with ServiceNow not connected there are no write actions; a resolved ticket offers only a comment and a note', () => {
  assert.doesNotMatch(bare({ canWrite: false }).html, /data-act="itsm-/);
  const resolved = bare({ rec: rec({ state: { value: '6', label: 'Resolved' } }), phase: 'started' }).html;
  assert.doesNotMatch(resolved, /data-act="itsm-state"|data-act="itsm-resolve"/);
});

test('Board A has no tabs besides Activity: it is the story-first panel', () => {
  const { m } = bare();
  assert.equal(m.tabs, undefined);
  assert.doesNotMatch(renderFocus(m), /data-data="diff"|data-data="pr"|data-data="criteria"/);
});

test('a consent card is the shipped decision card, with the editable text, one button per choice and Cancel', async () => {
  const actions = new ItsmActions({ client: () => ({ choices: async () => [{ value: '3', label: 'On Hold' }, { value: '1', label: 'New' }] }) as never, runId: () => 'x' });
  const card = await actions.open('set-state', { number: 'INC0012345', table: 'incident', sysId: 'a'.repeat(32), stateValue: '2' });
  const { html } = bare({ card });
  // A card the person opened from an action is blue (nothing is done yet), named by its action, and its text box takes the cursor.
  assert.match(html, /<section class="decision tone-blue"><p class="dl"><i class="dot" aria-hidden="true"><\/i><span class="lbl tl">Set state · nothing sent yet<\/span>/);
  assert.match(html, /<textarea id="itsm-text" class="vtext" data-key="itsm-1"[^>]*data-autofocus="1"/);
  assert.match(html, /data-act="itsm-confirm" data-data="3"[^>]*>Set to On Hold<\/button>/);
  assert.match(html, /data-act="itsm-confirm" data-data="1"[^>]*>Set to New<\/button>/);
  assert.match(html, /class="act ghost" data-act="itsm-cancel"[^>]*>Cancel<\/button>/);
  assert.match(html, /Nothing is written until you press a button/);
});

test('A lifecycle card (it waits on the person) stays yellow, "Needs you"', () => {
  const d = cardDecision({ id: 'c', kind: 'publish', target: { number: 'INC0012345', table: 'incident', sysId: 'a'.repeat(32) }, title: 'Post the report?', phase: 'idle' });
  assert.equal(d.tone, 'yellow');
  assert.equal(d.label, 'Needs you');
});

test('A note the Activity line shows whole has no hover (it would only repeat the line)', () => {
  const short = 'Calculator group name:\nCalculator name: Risk Score Rollup (Script)\n\nRisk score: 55';
  const ev = itsmEvents([], [{ at: '2026-01-12 10:00:00', by: 'Scanner System', field: 'work_notes', text: short } as never], ME);
  assert.equal(ev[0]!.full, undefined);
  assert.equal(ev[0]!.text, 'Scanner System added a work note: Calculator group name: Calculator name: Risk Score Rollup (Script) Risk score: 55');
});

test('A comment or work note in Activity cut short carries its whole text for the hover, line breaks kept; the row stays one line', () => {
  const note = `Resolved by Hugo\n\nRoot cause: weak passwords.\nFix: 14-char minimum.\n${'More detail on the fix. '.repeat(10)}`.trim();
  const ev = itsmEvents([], [{ at: '2026-01-12 10:00:00', by: 'Hugo', field: 'work_notes', text: note } as never], ME);
  assert.equal(ev[0]!.full, note);
  assert.match(ev[0]!.text, /^Hugo added a work note: Resolved by Hugo Root cause: weak passwords\. Fix: 14-char minimum\. More detail.*…$/);
  // A line the poll already told gets the entry's full text instead of a second row.
  const told = itsmEvents([{ at: 1, kind: 'work-note', text: 'Hugo added a work note on INC1: Resolved by Hugo Root cause: weak passwords. Fix: 14-char minimum.' }], [{ at: '2026-01-12 10:00:00', by: 'Hugo', field: 'work_notes', text: note } as never], ME);
  assert.equal(told.length, 1);
  assert.equal(told[0]!.full, note);
  const r = rec();
  const html = renderFocus(buildFocus({ item: itemOf(r), now: NOW, story: itsmStory(r, '', NOW), start: itsmStartView('start'), itsm: itsmFocusInput({ rec: r, now: NOW, activity: [], journal: [{ at: '2026-11-16 10:00:00', by: 'Hugo', field: 'work_notes', text: note } as never], me: ME, canWrite: true }) }));
  assert.match(html, /<span class="rt hasfull" tabindex="0">Hugo added a work note: [^<]*<span class="rfull" role="tooltip">Resolved by Hugo\n\nRoot cause: weak passwords\.\nFix: 14-char minimum\.\nMore detail[^<]*<\/span><\/span>/);
});

// ---- Board B: with its Jira counterpart --------------------------------------------------------------------------------------

test('with a counterpart the key stays the ITSM number and the meta starts with the Jira key and its type', () => {
  const { m, html } = withJira();
  assert.equal(m.key, 'INC0012401');
  assert.match(m.head.meta, /^ABC-135 · Bug · In Progress/);
  assert.match(html, /<span class="mono key">INC0012401<\/span><span class="lbl">ABC-135 · Bug · In Progress/);
});

test('with a counterpart the header buttons are ServiceNow and Jira, with no Refine in PO mode', () => {
  const { m, html } = withJira();
  assert.deepEqual(m.actions.filter((a) => a.id === 'open-itsm' || a.id === 'open-jira' || a.id.startsWith('refine-')).map((a) => a.id), ['open-itsm', 'open-jira'], 'no Refine of either kind');
  assert.match(html, />ServiceNow<\/button>/);
  assert.match(html, />Jira<\/button>/);
  assert.doesNotMatch(html, /Refine in PO mode/);
});

test('with a counterpart Start runs the normal pipeline and the note says Dev - <JIRA-KEY>', () => {
  const { html } = withJira();
  assert.match(html, /<span class="lab">Start<\/span>/);
  assert.match(html, /opens <span class="mono">Dev - ABC-135<\/span> beside this screen/);
  assert.doesNotMatch(html, /Dev - INC0012401/);
});

test('with a counterpart the Jira criteria stay, with the SLA card beside them and the ITSM Activity and actions below', () => {
  const { html } = withJira();
  assert.match(html, /Acceptance criteria/);
  assert.match(html, /class="card slacard"/);
  assert.match(html, /data-act="itsm-comment"/);
  assert.match(html, /Customer says it still fails/);
});

test('STRUCTURE: the SLA card is drawn from the SLA card model, not from literals (a record with no clock draws none)', () => {
  assert.doesNotMatch(bare({ rec: rec({ sla: [] }) }).html, /slacard/);
});

test('a comment the poll already told (an Activity line) is not listed a second time from the journal', () => {
  const r = rec();
  const entry = { field: 'comments' as const, by: 'Bob Other', at: '2026-11-16 13:40:00', text: 'Customer says it still fails' };
  const once = itsmFocusInput({ rec: r, now: NOW, activity: LOG, journal: [entry], me: ME, canWrite: true });
  assert.equal(once.activity.filter((e) => /Customer says it still fails/.test(e.text)).length, 1);
  const other = itsmFocusInput({ rec: r, now: NOW, activity: [], journal: [entry, { ...entry, field: 'work_notes' as const, by: 'alice', text: 'Checked the gateway logs' }], me: ME, canWrite: true });
  assert.deepEqual(other.activity.map((e) => e.text).sort(), ['Bob Other commented: Customer says it still fails', 'You added a work note: Checked the gateway logs']);
});

// ---- 2.4.0 B4 ---------------------------------------------------------------------------------------------------------------------------

test('M5f: the Activity card of a bare ITSM item shows the spend line (chip Spend), oldest below newest, with the ITSM lines; without spend there is no such line', () => {
  const r = rec();
  const build = (spent?: { at: number; text: string }[]) => {
    const m = buildFocus({ item: itemOf(r), now: NOW, story: itsmStory(r, 'd', NOW), start: itsmStartView('started'), itsm: itsmFocusInput({ rec: r, now: NOW, activity: LOG, journal: [], me: ME, canWrite: true }), ...(spent ? { spent } : {}) });
    return { m, html: renderFocus(m) };
  };
  const withSpend = build([{ at: at(14, 20), text: 'Spent $5.80 on this ticket: Triage $1.10' }]);
  assert.match(withSpend.html, /Spent \$5\.80 on this ticket/);
  assert.match(withSpend.html, /<span class="chip">Spend<\/span>/);
  assert.ok(withSpend.html.indexOf('Spent $5.80') < withSpend.html.indexOf('Customer says it still fails'), 'newest first: 14:20 before 14:10');
  assert.doesNotMatch(build().html, /Spend<\/span>/);
});

test('M1: the routing card is drawn in the focus as the shipped decision card with its options (lead flagged) and buttons', () => {
  const r = rec();
  const routing = routingDecision(r.number, rankRoutes({ className: 'Incident', group: 'Payments', mappedProject: 'PAY', hasRepro: true }));
  const m = buildFocus({ item: itemOf(r), now: NOW, story: itsmStory(r, 'd', NOW), start: itsmStartView('started'), itsm: itsmFocusInput({ rec: r, now: NOW, activity: LOG, journal: [], me: ME, routing, canWrite: true }) });
  const html = renderFocus(m);
  assert.match(html, /Needs routing/);
  assert.match(html, /<ul class="dopts">/);
  assert.match(html, /class="dopt lead"[\s\S]*Defect: create a Jira ticket[\s\S]*ranked first by the evidence/);
  assert.equal((html.match(/data-act="itsm-route"/g) ?? []).length, 4);
  assert.match(html, /data-act="itsm-route"[^>]*data-data="defect"/);
});
