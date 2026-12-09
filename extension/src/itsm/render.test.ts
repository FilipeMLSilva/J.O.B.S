// M5: the ITSM tracker section as drawn: in Dev (renderQueue) and PO (renderPoQueue), with the SHIPPED row and group renderers and the existing
// tone classes; the heading "ITSM" with its count, above Needs you; absent when empty; no new visual component (no new class); selecting does not throw.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderCockpit, renderItsmSection, renderQueue, type CockpitViewState } from '../cockpit/render.js';
import { buildQueue, type PrInput, type TicketInput } from '../queue/states.js';
import { renderPoQueue } from '../po/cockpit/render.js';
import type { ItsmRecord, ItsmSla } from './types.js';

const NOW = Date.UTC(2026, 10, 16, 14, 30, 0);
const min = (n: number): number => n * 60_000;
const sla = (pct: number, o: Partial<ItsmSla> = {}): ItsmSla => ({ name: 'Resolution', percentage: pct, breached: false, stage: 'in_progress', plannedEnd: NOW + min(38), ...o });
const rec = (number: string, o: Partial<ItsmRecord> = {}): ItsmRecord => ({ sysId: number.toLowerCase().padEnd(32, '0'), number, table: 'incident', className: 'Incident', shortDescription: `Short ${number}`, state: { value: '2', label: 'In Progress' }, group: { sysId: 'g', name: 'Payments' }, assignee: { sysId: 'me', name: 'Alice' }, assignedToMe: true, inMyGroup: true, watching: false, openedByMe: false, updatedAt: '', modCount: 1, sla: [], ...o });
const pr = (n: number, repo: string, title: string, o: Partial<PrInput> = {}): PrInput => ({ repo, number: n, title, author: 'alice-dev', createdAt: new Date(NOW - 86_400_000).toISOString(), draft: false, ci: 'passing', review: 'pending', merge: 'clean', ...o });
const tk = (key: string): TicketInput => ({ key, summary: key, status: 'In Progress', assignee: 'alice-dev' });

function state(over: Partial<Parameters<typeof buildQueue>[0]> = {}, view: Partial<CockpitViewState> = {}): CockpitViewState {
  const queue = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, ...over });
  return { queue, filter: 'all', query: '', showIgnored: false, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2.4.0' }, now: NOW, ...view };
}

const data = (): Partial<Parameters<typeof buildQueue>[0]> => ({
  tickets: [tk('ABC-131')],
  prs: [pr(44, 'h/acme/billing-svc', '[ABC-131] a', { ci: 'pending' }), pr(12, 'h/acme/notify-svc', '[ABC-131] b'), pr(5, 'h/acme/web', '[ABC-5] other', { author: 'bob', review: 'pending' })],
  itsm: {
    records: [rec('INC0000001', { sla: [sla(82)] }), rec('INC0000002', { sla: [sla(55, { plannedEnd: NOW + min(130) })] }), rec('INC0000003', { state: { value: '1', label: 'New' }, assignee: undefined, assignedToMe: false })],
    links: { INC0000002: { jira: 'ABC-131' } },
  },
});

test('Dev: the heading is ITSM with its count, and the section comes before Needs you', () => {
  const html = renderQueue(state(data()));
  assert.match(html, /<div class="grp itsm"><h3>ITSM<\/h3><span class="n">3<\/span><\/div>/);
  // The header carries no "+ New" button; the command and jobsItsmCreate stay.
  assert.doesNotMatch(html, /itsm-new|\+ New/);
  assert.ok(html.indexOf('<h3>ITSM</h3>') < html.indexOf('<h3>Needs you</h3>'));
});

test('Dev: rows are the shipped ones: the SLA colour is the tone class, the pill is the phase or the Needs X label, the meta is "<group> · <time left>"', () => {
  const html = renderQueue(state(data()));
  assert.match(html, /class="row itsm tone-red[^"]*"[^>]*data-id="itsm:INC0000001"/);
  assert.match(html, /<span class="m">Payments · 38 min left<\/span>/);
  assert.match(html, /<span class="pill">Needs triage<\/span>/);
  assert.match(html, /<span class="pill">Needs assignee<\/span>/);
});

test('Dev: a multi-repo item is the shipped collapsible group: one SLA dot on the left, three share dots, and its PRs when open', () => {
  const s = state(data());
  const closed = renderQueue(s);
  assert.match(closed, /class="row prgroup itsm tone-yellow[^"]*"[^>]*data-id="itsm:INC0000002"/);
  assert.match(closed, /ABC-131 · 2 repos · 2 h 10 min left/);
  const grp = closed.slice(closed.indexOf('data-id="itsm:INC0000002"'));
  assert.equal((grp.slice(0, grp.indexOf('<span class="rb">')).match(/<i class="dot /g) ?? []).length, 1, 'one left dot');
  assert.match(grp, /class="more3" role="img"/);
  assert.ok(!closed.includes('class="kids"'), 'closed: no PR rows');
  const open = renderQueue({ ...s, expanded: ['itsm:INC0000002'] });
  assert.match(open, /<div class="kids" role="group"/);
  assert.match(open, /\[ABC-131\] a/);
});

test('Dev: the counterpart appears only under the ITSM item; another ticket\'s PR stays in its own section', () => {
  const html = renderQueue(state(data()));
  assert.equal((html.match(/\[ABC-131\] a/g) ?? []).length, 0, 'folded into a closed group: not drawn on its own');
  assert.ok(html.includes('[ABC-5] other'));
});

test('Dev: no ITSM items, no ITSM section and no heading', () => {
  const html = renderQueue(state({ tickets: [tk('ABC-1')] }));
  assert.ok(!html.includes('ITSM'));
});

test('Dev: an ignored ITSM row is not counted and not drawn', () => {
  const html = renderQueue(state({ ...data(), ignore: { tickets: ['key:INC0000003'] } }));
  assert.match(html, /<h3>ITSM<\/h3><span class="n">2<\/span>/);
  assert.ok(!html.includes('INC0000003'));
});

test('the section adds no new class: every class it uses is one the queue already draws', () => {
  const html = renderItsmSection(state(data()).queue.items, undefined);
  const used = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
  const shipped = new Set(['qgrp', 'grp', 'itsm', 'n', 'row', 'prgroup', 'tone-red', 'tone-yellow', 'tone-grey', 'tone-blue', 'tone-green', 'dots', 'dot', 'rb', 'rk', 'k', 'mono', 'm', 't', 'p', 'share', 'more3', 'pill', 'kids', 'open', 'sel', 'ignored', 'un', 'ub', 'badge', 'kind-branch', 'needs-you', 'running', 'watching', 'backlog']);
  for (const c of used) assert.ok(shipped.has(c), `new class ${c}`);
});

test('the whole cockpit draws with ITSM rows, and a selected ITSM row does not throw', () => {
  const s = state(data(), { selected: 'itsm:INC0000001' });
  assert.doesNotThrow(() => renderCockpit(s));
  assert.match(renderCockpit(s), /aria-selected="true"[^>]*data-id="itsm:INC0000001"/);
});

test('the freshness line takes the ITSM read in: its failure shows on the one line, and absent ITSM changes nothing', () => {
  const fine = { busy: false, lastUpdated: NOW - 60_000 };
  const calm = renderQueue(state(data(), { prsRefresh: fine, ticketsRefresh: fine }));
  const failed = renderQueue(state(data(), { prsRefresh: fine, ticketsRefresh: fine, itsmRefresh: { busy: false, failed: 'Your ServiceNow login has expired.' } }));
  assert.ok(!/login has expired/.test(calm));
  assert.match(failed, /login has expired/);
});

test('PO: the ITSM section is drawn above the tracker groups with the same row, and the "nothing needs you" line is not shown over it', () => {
  const s = state(data());
  const fresh = { text: 'Updated', stale: false, busy: false, tone: 'fresh' as const };
  const html = renderPoQueue({ query: '', collapsed: { 'needs-you': false, running: false, watching: true }, watchShown: 6, unread: {}, fresh, now: NOW, itsmHtml: renderItsmSection(s.queue.items, undefined), view: { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false } });
  assert.match(html, /<h3>ITSM<\/h3><span class="n">3<\/span>/);
  assert.match(html, /data-id="itsm:INC0000001"/);
  assert.ok(!html.includes('Nothing needs you and nothing is running'));
});

test('PO: with no ITSM html nothing is added', () => {
  const fresh = { text: 'Updated', stale: false, busy: false, tone: 'fresh' as const };
  const html = renderPoQueue({ query: '', collapsed: { 'needs-you': false, running: false, watching: true }, watchShown: 6, unread: {}, fresh, now: NOW, view: { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false } });
  assert.ok(!html.includes('ITSM'));
});
