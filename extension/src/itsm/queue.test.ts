// M3: the ITSM group in the queue: above Needs you, never Running, shown only with items, ITSM owns its Jira counterpart (the ticket, its PRs,
// its branches and its run leave every other group), multi-repo is the shipped collapsible group (left dot = SLA, share dots = PR states),
// the link store and the text scan, ignore patterns, sorting by urgency.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleQueue } from '../cockpit/model.js';
import { renderQueue } from '../cockpit/render.js';
import { classChips, hiddenClassSet, isHiddenClass } from './classes.js';
import { buildDefs } from '../wizard/settingsModel.js';
import { buildSettingsHtml } from '../wizard/settingsHtml.js';
import { HARNESS_UI } from '../ui/harness.js';
import { buildQueue, type PrInput, type RunInput, type TicketInput } from '../queue/states.js';
import { ItsmLinks, memoryLinkStore, numbersIn, resolveCounterparts } from './links.js';
import type { ItsmLink, ItsmRecord, ItsmSla } from './types.js';

const NOW = Date.UTC(2026, 10, 16, 14, 30, 0);
const min = (n: number): number => n * 60_000;
const ME = 'alice-dev';
const REPO_A = 'ghe.example.test/acme/billing-svc';
const REPO_B = 'ghe.example.test/acme/notify-svc';

const sla = (pct: number, o: Partial<ItsmSla> = {}): ItsmSla => ({ name: 'Resolution', percentage: pct, breached: false, stage: 'in_progress', plannedEnd: NOW + min(60), ...o });
const rec = (number: string, o: Partial<ItsmRecord> = {}): ItsmRecord => ({ sysId: number.toLowerCase().padEnd(32, '0'), number, table: 'incident', className: 'Incident', shortDescription: `Short ${number}`, state: { value: '2', label: 'In Progress' }, group: { sysId: 'g', name: 'Payments' }, assignee: { sysId: 'me', name: 'Alice' }, assignedToMe: true, inMyGroup: true, watching: false, openedByMe: false, updatedAt: '', modCount: 1, sla: [], ...o });
const pr = (n: number, repo: string, title: string, o: Partial<PrInput> = {}): PrInput => ({ repo, number: n, title, author: ME, createdAt: new Date(NOW - 86_400_000).toISOString(), draft: false, ci: 'passing', review: 'pending', merge: 'clean', ...o });
const tk = (key: string, summary: string, o: Partial<TicketInput> = {}): TicketInput => ({ key, summary, status: 'In Progress', assignee: ME, ...o });
const run = (key: string, o: Partial<RunInput> = {}): RunInput => ({ key, title: `Run ${key}`, status: 'running', stage: 'Development', ...o });

const build = (o: Partial<Parameters<typeof buildQueue>[0]> = {}) => buildQueue({ now: NOW, me: { github: ME, jira: ME }, ...o });
const byId = (q: ReturnType<typeof build>, id: string) => q.items.find((i) => i.id === id);

test('with no ITSM records there is no ITSM group, no row and no count', () => {
  const q = build({ tickets: [tk('ABC-1', 'plain')] });
  assert.equal(q.counts.itsm, 0);
  assert.equal(q.items.some((i) => i.group === 'itsm'), false);
  assert.equal(visibleQueue(q, { filter: 'all', query: '', showIgnored: false }).sections.some((s) => s.group === 'itsm'), false);
});

test('the ITSM section is the first section, above Needs you, with its count', () => {
  const q = build({ prs: [pr(1, REPO_A, '[ABC-9] x', { author: 'bob', review: 'pending' })], itsm: { records: [rec('INC0000001', { sla: [sla(80)] }), rec('INC0000002')] } });
  const v = visibleQueue(q, { filter: 'all', query: '', showIgnored: false });
  assert.deepEqual(v.sections.map((s) => s.group), ['itsm', 'needs-you', 'running', 'watching', 'backlog']);
  assert.equal(v.sections[0]!.label, 'ITSM');
  assert.equal(v.sections[0]!.count, 2);
  assert.equal(q.counts.itsm, 2);
  assert.equal(q.needsYou, 1, 'ITSM is not counted in Needs you');
});

test('an ITSM item never moves to Running, even when its Jira counterpart has a run going', () => {
  const q = build({ tickets: [tk('ABC-131', 'Refund e-mail')], runs: [run('ABC-131')], itsm: { records: [rec('INC0000001')], links: { INC0000001: { jira: 'ABC-131' } } } });
  assert.equal(q.counts.running, 0);
  assert.equal(q.items.filter((i) => i.group === 'running').length, 0);
  const item = byId(q, 'itsm:INC0000001')!;
  assert.equal(item.group, 'itsm');
  assert.equal(item.state, 'Fixing');
});

test('ITSM owns its counterpart: the Jira ticket, its PRs, its branch rows and its run leave every other group', () => {
  const q = build({
    tickets: [tk('ABC-131', 'Refund e-mail', { branches: [{ repo: REPO_B, branch: 'ABC-131-x', ahead: 2 }] }), tk('ABC-5', 'Another')],
    prs: [pr(44, REPO_A, '[ABC-131] Queue the e-mail'), pr(12, REPO_B, '[ABC-131] Template', { ci: 'pending' }), pr(7, REPO_A, '[ABC-5] Other work')],
    runs: [run('ABC-131'), run('ABC-6')],
    itsm: { records: [rec('INC0000001', { sla: [sla(40)] })], links: { INC0000001: { jira: 'ABC-131' } } },
  });
  const left = q.items.filter((i) => i.group !== 'itsm').map((i) => i.id);
  assert.ok(!left.some((id) => id.includes('44') || id.endsWith('#12') || id === 'ABC-131' || id.startsWith('branch:')), `left: ${left.join(', ')}`);
  assert.ok(left.some((id) => id.endsWith('#7')), "another ticket's PR is untouched");
  assert.ok(left.includes('ABC-6'), "another ticket's run is untouched");
  const g = byId(q, 'itsm:INC0000001')!;
  assert.equal(g.kind, 'prgroup');
  assert.deepEqual(g.children!.map((c) => c.id).sort(), [`${REPO_A}#44`, `${REPO_B}#12`, `branch:${REPO_B}#ABC-131-x`].sort());
  assert.equal(g.ref.key, 'ABC-131');
  assert.equal(g.itsm!.jiraKey, 'ABC-131');
});

test('multi-repo (2+ PRs): the left dot is the SLA tone, the share dots are the PRs\' own states, the meta says the repos and the time left', () => {
  const q = build({
    tickets: [tk('ABC-131', 'Refund e-mail')],
    prs: [pr(44, REPO_A, '[ABC-131] a', { ci: 'pending' }), pr(12, REPO_B, '[ABC-131] b', { ci: 'passing' })],
    itsm: { records: [rec('INC0000001', { sla: [sla(55, { plannedEnd: NOW + min(130) })] })], links: { INC0000001: { jira: 'ABC-131' } } },
  });
  const g = byId(q, 'itsm:INC0000001')!;
  assert.equal(g.kind, 'prgroup');
  assert.equal(g.tone, 'yellow');
  assert.deepEqual(g.dots!.map((d) => d.tone), ['yellow'], 'one left dot: the SLA tone');
  assert.deepEqual(g.tags!.map((t) => t.label).sort(), ['Pipelines Running', 'Waiting on reviews']);
  assert.equal(g.meta, 'ABC-131 · 2 repos · 2 h 10 min left');
  assert.equal(g.state, 'Fix in review');
});

test('one PR is not a group: the row is a plain ITSM ticket row with the PR\'s waiting words, and the PR is hidden', () => {
  const q = build({
    prs: [pr(44, REPO_A, '[ABC-131] a', { ci: 'passing' })],
    tickets: [tk('ABC-131', 'x')],
    itsm: { records: [rec('INC0000001')], links: { INC0000001: { jira: 'ABC-131' } } },
  });
  const i = byId(q, 'itsm:INC0000001')!;
  assert.equal(i.kind, 'ticket');
  assert.equal(i.children, undefined);
  assert.equal(i.state, 'Waiting on reviews');
  assert.equal(q.items.some((x) => x.kind === 'pr'), false);
});

test('the counterpart is found by the ITSM number in the Jira summary or description, with no stored link', () => {
  const bySummary = build({ tickets: [tk('ABC-9', 'Fix INC0000001: refund mail')], prs: [pr(1, REPO_A, '[ABC-9] x'), pr(2, REPO_B, '[ABC-9] y')], itsm: { records: [rec('INC0000001')] } });
  assert.equal(byId(bySummary, 'itsm:INC0000001')!.itsm!.jiraKey, 'ABC-9');
  assert.equal(bySummary.items.some((i) => i.kind === 'pr'), false);
  const byText = build({ tickets: [tk('ABC-9', 'Refund mail', { description: 'From INC0000001, see journal' })], itsm: { records: [rec('INC0000001')] } });
  assert.equal(byText.items.some((i) => i.id === 'ABC-9'), false);
  assert.equal(byId(byText, 'itsm:INC0000001')!.itsm!.jiraKey, 'ABC-9');
});

test('a Jira ticket that names no ITSM number and has no link is left exactly where it was', () => {
  const q = build({ tickets: [tk('ABC-9', 'Refund mail')], prs: [pr(1, REPO_A, '[ABC-9] x', { author: 'bob' })], runs: [run('ABC-9')], itsm: { records: [rec('INC0000001')] } });
  assert.equal(byId(q, 'itsm:INC0000001')!.itsm!.jiraKey, undefined);
  assert.ok(q.items.some((i) => i.kind === 'run' && i.key === 'ABC-9'));
  assert.ok(q.items.some((i) => i.kind === 'pr'));
});

test('one Jira ticket stands for one ITSM item: when two name it, the lower number keeps it', () => {
  const q = build({ tickets: [tk('ABC-9', 'For INC0000002 and INC0000001')], itsm: { records: [rec('INC0000002'), rec('INC0000001')] } });
  assert.equal(byId(q, 'itsm:INC0000001')!.itsm!.jiraKey, 'ABC-9');
  assert.equal(byId(q, 'itsm:INC0000002')!.itsm!.jiraKey, undefined);
});

test('B2b: a lifecycle order about a FOLDED counterpart folds into the ITSM row: "Needs move to In Review", its card in the ITSM focus, not in Needs you', () => {
  const q = build({ tickets: [tk('ABC-9', 'Refund mail')], decisions: [{ id: 'd1', key: 'ABC-9', text: 'Move to In Review?', kind: 'offer-review' }], itsm: { records: [rec('INC0000001', { sla: [sla(30)] })], links: { INC0000001: { jira: 'ABC-9' } } } });
  assert.equal(q.items.some((i) => i.id === 'd1'), false, 'no row of its own in Needs you');
  assert.equal(q.needsYou, 0);
  const item = byId(q, 'itsm:INC0000001')!;
  assert.equal(item.state, 'Needs move to In Review');
  assert.equal(item.lifecycleId, 'd1', 'the focus finds the order to draw its card');
  assert.equal(item.group, 'itsm');
  assert.equal(item.tone, 'grey', 'the colour stays the SLA colour');
});

test('B2b: each order kind names itself in the label; the oldest order of a ticket stands', () => {
  const label = (kind: 'order-start' | 'offer-review' | 'decide-done'): string => byId(build({ tickets: [tk('ABC-9', 'x')], decisions: [{ id: 'd', key: 'ABC-9', text: 't', kind }], itsm: { records: [rec('INC0000001')], links: { INC0000001: { jira: 'ABC-9' } } } }), 'itsm:INC0000001')!.state;
  assert.equal(label('order-start'), 'Needs move to In Progress');
  assert.equal(label('offer-review'), 'Needs move to In Review');
  assert.equal(label('decide-done'), 'Needs move to Done');
  const q = build({ tickets: [tk('ABC-9', 'x')], decisions: [{ id: 'new', key: 'ABC-9', text: 't', kind: 'decide-done', at: 2 }, { id: 'old', key: 'ABC-9', text: 't', kind: 'order-start', at: 1 }], itsm: { records: [rec('INC0000001')], links: { INC0000001: { jira: 'ABC-9' } } } });
  assert.equal(byId(q, 'itsm:INC0000001')!.lifecycleId, 'old');
});

test('B2b: an order carried by a folded pull request (its "ready for review" row) folds too', () => {
  const q = build({
    tickets: [tk('ABC-9', 'Refund mail')],
    prs: [pr(44, REPO_A, '[ABC-9] Queue the e-mail')],
    decisions: [{ id: 'offer-review:ABC-9', key: 'ABC-9', pr: `${REPO_A}#44`, text: 'Move to In Review?', kind: 'offer-review', at: 1 }],
    itsm: { records: [rec('INC0000001')], links: { INC0000001: { jira: 'ABC-9' } } },
  });
  assert.equal(q.needsYou, 0);
  assert.equal(byId(q, 'itsm:INC0000001')!.state, 'Needs move to In Review');
});

test('B2b: an order about a Jira ticket NO ITSM item owns stays where it was, in Needs you', () => {
  const q = build({ tickets: [tk('ABC-9', 'x'), tk('ABC-5', 'other')], decisions: [{ id: 'd5', key: 'ABC-5', text: 'Move to In Review?', kind: 'offer-review' }], itsm: { records: [rec('INC0000001')], links: { INC0000001: { jira: 'ABC-9' } } } });
  assert.ok(q.items.some((i) => i.id === 'd5' && i.group === 'needs-you'));
  assert.equal(byId(q, 'itsm:INC0000001')!.state, 'Fixing');
});

test('B2b: a resolved ITSM ticket does not turn into a "Needs" row for a stale order', () => {
  const q = build({ tickets: [tk('ABC-9', 'x')], decisions: [{ id: 'd', key: 'ABC-9', text: 't', kind: 'offer-review' }], itsm: { records: [rec('INC0000001', { state: { value: '6', label: 'Resolved' } })], links: { INC0000001: { jira: 'ABC-9' } } } });
  assert.equal(byId(q, 'itsm:INC0000001')!.state, 'Resolved');
});

test('Closed and Canceled leave the section; Resolved stays, read-only and grey', () => {
  const q = build({ itsm: { records: [rec('INC0000001', { state: { value: '7', label: 'Closed' } }), rec('INC0000002', { state: { value: '8', label: 'Canceled' } }), rec('INC0000003', { state: { value: '6', label: 'Resolved' }, sla: [sla(90)] })] } });
  assert.deepEqual(q.items.map((i) => i.id), ['itsm:INC0000003']);
  assert.equal(q.items[0]!.tone, 'grey');
  assert.equal(q.items[0]!.state, 'Resolved');
});

test('an unknown state is its own label, neutral, and reported in itsmUnknown once', () => {
  const q = build({ itsm: { records: [rec('INC0000001', { state: { value: '99', label: 'Frobnicating' } }), rec('INC0000002', { state: { value: '99', label: 'Frobnicating' } })] } });
  assert.deepEqual(q.itsmUnknown, ['Frobnicating']);
  assert.ok(q.items.every((i) => i.state === 'Frobnicating' && i.tone === 'grey'));
});

test('ignore patterns apply to ITSM rows as to tickets (an ignored row is flagged and not counted)', () => {
  const q = build({ ignore: { tickets: ['key:INC0000002'] }, itsm: { records: [rec('INC0000001'), rec('INC0000002')] } });
  assert.equal(byId(q, 'itsm:INC0000002')!.ignored, true);
  assert.equal(byId(q, 'itsm:INC0000001')!.ignored, false);
  assert.equal(q.counts.itsm, 1);
});

test('the section is ordered by urgency: red, yellow, blue, grey, and within a colour the least time left first', () => {
  const bob = { assignee: { sysId: 'b', name: 'Bob' }, assignedToMe: false };
  const q = build({
    itsm: {
      records: [
        rec('INC0000001', { sla: [sla(10, { plannedEnd: NOW + min(500) })] }),
        rec('INC0000002', { sla: [sla(90, { plannedEnd: NOW + min(50) })] }),
        rec('INC0000003', { ...bob, sla: [sla(10)] }),
        rec('INC0000004', { sla: [sla(60)] }),
        rec('INC0000005', { sla: [sla(95, { plannedEnd: NOW + min(10) })] }),
      ],
    },
  });
  assert.deepEqual(q.items.map((i) => i.key), ['INC0000005', 'INC0000002', 'INC0000004', 'INC0000003', 'INC0000001']);
  assert.deepEqual(q.items.map((i) => i.tone), ['red', 'red', 'yellow', 'blue', 'grey']);
});

test('an ITSM row held by someone else is blue "In Progress by Other", and yellow again as its SLA closes in', () => {
  const bob = { assignee: { sysId: 'b', name: 'Bob' }, assignedToMe: false };
  const q = build({ itsm: { records: [rec('INC0000001', { ...bob, sla: [sla(10)] }), rec('INC0000002', { ...bob, sla: [sla(60)] })] } });
  assert.deepEqual(q.items.map((i) => [i.key, i.state, i.tone]), [['INC0000002', 'In Progress by Other', 'yellow'], ['INC0000001', 'In Progress by Other', 'blue']]);
});

test('the Needs X labels reach the row: assignee, triage, start, routing, approval', () => {
  const links: Record<string, ItsmLink> = { INC0000004: { jira: 'ABC-4' }, INC0000005: { triaged: true, needs: 'routing' }, INC0000006: { jira: 'ABC-6', needs: 'approval' } };
  const q = build({
    tickets: [tk('ABC-4', 'x', { status: 'To Do' }), tk('ABC-6', 'y')],
    runs: [run('ABC-6')],
    itsm: {
      records: [
        rec('INC0000001', { state: { value: '1', label: 'New' }, assignee: undefined, assignedToMe: false }),
        rec('INC0000003'),
        rec('INC0000004'),
        rec('INC0000005'),
        rec('INC0000006'),
      ],
      links,
    },
  });
  const label = (n: string) => byId(q, `itsm:${n}`)!.state;
  assert.equal(label('INC0000001'), 'Needs assignee');
  assert.equal(label('INC0000003'), 'Needs triage');
  assert.equal(label('INC0000004'), 'Needs start');
  assert.equal(label('INC0000005'), 'Needs routing');
  assert.equal(label('INC0000006'), 'Needs approval');
});

test('the tabs: an ITSM row shows under All and Tickets, not under PRs or Backlog', () => {
  const q = build({ itsm: { records: [rec('INC0000001')] } });
  const n = (filter: 'all' | 'tickets' | 'prs' | 'backlog') => visibleQueue(q, { filter, query: '', showIgnored: false }).total;
  assert.deepEqual([n('all'), n('tickets'), n('prs'), n('backlog')], [1, 1, 0, 0]);
});

// ---- the link store and the text scan ----

test('the link store remembers the Jira counterpart and where the lifecycle stands, both ways, and survives a reload', () => {
  const store = memoryLinkStore();
  const links = new ItsmLinks(store, () => 42);
  links.set('inc0000001', { jira: 'abc-9', triaged: true });
  links.set('INC0000001', { needs: 'routing' });
  assert.deepEqual(links.get('INC0000001'), { jira: 'ABC-9', triaged: true, needs: 'routing', at: 42 });
  assert.equal(links.itsmOf('abc-9'), 'INC0000001');
  assert.equal(new ItsmLinks(store).itsmOf('ABC-9'), 'INC0000001');
  assert.throws(() => links.set('nonsense', {}), /not an ITSM record number/);
  assert.throws(() => links.set('INC0000002', { jira: 'not a key' }), /not a Jira key/);
  links.remove('INC0000001');
  assert.equal(links.get('INC0000001'), undefined);
});

test('numbersIn finds ITSM numbers and nothing that merely looks like one', () => {
  assert.deepEqual(numbersIn('Fix INC0012345 and ritm0045120, not ABC-123 or v2'), ['INC0012345', 'RITM0045120']);
  assert.deepEqual(resolveCounterparts(['INC0000001'], { INC0000001: { jira: 'ABC-1' } }, [{ key: 'ABC-2', summary: 'INC0000001' }]).get('INC0000001'), 'ABC-1', 'a stored link beats the text scan');
});

// ---- the ITSM types (classes) --------------------------------------------------------------------------------------------

test('The types of the read, most records first; a hidden one is still listed so it can be shown again', () => {
  const recs = [rec('INC1'), rec('AVUL1', { className: 'Application Remediation Task' }), rec('AVUL2', { className: 'Application Remediation Task' })];
  assert.deepEqual(classChips(recs, hiddenClassSet(['incident'])), [
    { name: 'Application Remediation Task', count: 2, hidden: false },
    { name: 'Incident', count: 1, hidden: true },
  ]);
  assert.equal(isHiddenClass('INCIDENT', hiddenClassSet(['Incident'])), true);
  assert.deepEqual([...hiddenClassSet('nonsense')], []);
});

test('The command box narrows ITSM rows by their class with type:', () => {
  const q = build({ itsm: { records: [rec('INC1'), rec('AVUL1', { className: 'Application Remediation Task' })] } });
  const shown = (query: string) => visibleQueue(q, { filter: 'all', query, showIgnored: false }).sections.flatMap((s) => s.items.map((i) => i.key));
  assert.deepEqual(shown('type:incident'), ['INC1']);
  assert.deepEqual(shown('type:"Application Remediation Task"'), ['AVUL1']);
});

test('Settings, ITSM: types to hide offers the types of the last read as Add buttons; a hidden one is disabled', () => {
  const def = buildDefs({ properties: { 'jobs.itsm.hiddenClasses': { type: 'array', items: { type: 'string' }, default: [], title: 'ITSM: types to hide' } } });
  const store = { read: () => ({ value: ['Incident'] }), write: async () => undefined } as never;
  const html = buildSettingsHtml(def, store, HARNESS_UI, { exposed: false }, { itsmTypes: [{ name: 'Universal Request', count: 1 }, { name: 'Incident', count: 3 }] });
  assert.match(html, /data-add="Universal Request">Hide Universal Request \(1\)<\/button>/);
  assert.match(html, /data-add="Incident" disabled title="Already hidden">Hide Incident \(3\)/);
  assert.match(buildSettingsHtml(def, store, HARNESS_UI, { exposed: false }, {}), /Open the cockpit once with ITSM on/);
  assert.doesNotMatch(renderQueue({ queue: build({ itsm: { records: [rec('INC1'), rec('A1', { className: 'Other' })] } }), filter: 'all', query: '', showIgnored: false, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2.4.3' }, now: NOW }), /iclasses|itsm-class/, 'no chips in the cockpit');
});
