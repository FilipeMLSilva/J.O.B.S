// close-out (UI follow-ups): the Overview header and the tabs stay on one line, a narrow window can reach the Overview and come back, the tray's line in PO mode is the
// frame's badge-and-pill line (Dev's stays Dev's), a created ticket's Epic picker keeps its chevron on the line, the "Filled from chat" tag says how long ago, a batch's title
// says who it is from, and the shipped Dev cockpit keeps KIT.md's look for what PO mode restyled. Each is proved BOTH ways (the new form where it belongs, the old one where it must stay).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COCKPIT_CSS, renderCockpit } from '../../cockpit/render.js';
import { renderTray } from '../../cockpit/notifyRender.js';
import { trayOf } from '../../cockpit/notifyView.js';
import type { NotifyEntry } from '../../notify/types.js';
import { freshness } from '../../viewers/refresh.js';
import { optionsFor } from '../tracker/options.js';
import { filledAge, filledTag } from '../filledTag.js';
import { demoCounts, demoLists, demoQuestionDetail, demoSurface, demoTracker, DEMO_NOW } from './demo.js';
import { PO_CSS } from './css.js';
import { renderPoFocus, renderPoOverview, renderPoQueue } from './render.js';

const MIN = 60_000;
const fresh = freshness({ busy: false, lastUpdated: DEMO_NOW - 60_000 }, DEMO_NOW);
const overview = (over: Record<string, unknown> = {}): string =>
  renderPoOverview({ projects: Object.entries(demoCounts().counts).map(([key, counts]) => ({ key, counts, needYou: 1 })), needYou: 11, filter: '', sort: 'needs', configured: 6, ...over } as never);
const bill14 = () => demoTracker().needsYou.find((i) => i.key === 'BILL-14')!;

test('Overview header: one line (no wrap class), "New ticket" last on it; the count line gives way, the filter shrinks; nothing has an inline width', () => {
  const h = overview();
  const head = /<div class="u-row ovh">(.*?)<\/div><div class="u-g2">/s.exec(h)?.[1] ?? '';
  assert.ok(head, 'the header row is the .ovh row');
  assert.doesNotMatch(head, /u-wrap/);
  assert.doesNotMatch(head, /style="/, 'no inline width: the filter shrinks by its class');
  assert.ok(head.indexOf('Overview') < head.indexOf('Filter projects') && head.indexOf('Filter projects') < head.indexOf('Sort:') && head.indexOf('Sort:') < head.indexOf('New batch') && head.indexOf('New batch') < head.indexOf('New ticket'));
  assert.ok(head.endsWith('New ticket</button>'), '"+ New ticket" is the last thing on the header line');
  assert.match(PO_CSS, /\.ovh \{ flex-wrap: nowrap; \}/);
  assert.match(PO_CSS, /\.ovh \.ovm \{[^}]*overflow: hidden; text-overflow: ellipsis/, 'the count line is what gives way');
  assert.match(PO_CSS, /\.ovh \.pg-inp \{ flex: 0 1 150px;/, 'the filter shrinks');
  assert.match(PO_CSS, /\.ovh \.act, \.ovh \.fchip \{ flex: none; white-space: nowrap; \}/, '"New ticket" never wraps or shrinks');
});

test('tabs: one line at a wide pane (nowrap), a narrow window may wrap them; a tab never breaks inside its name; the shipped strip still wraps by itself', () => {
  assert.match(PO_CSS, /@media \(min-width: 761px\) \{ \.tabscard \.tabs \{ flex-wrap: nowrap; overflow-x: auto;/);
  assert.match(PO_CSS, /\.tabscard \.tab \{ flex: none; white-space: nowrap; \}/);
  assert.match(COCKPIT_CSS, /\.tabs \{ display: flex; gap: 4px; flex-wrap: wrap; \}/);
});

test('narrow window: the tracker has an Overview button and the Overview a Tracker button, both only in the narrow form', () => {
  const q = renderPoQueue({ view: demoTracker(), query: '', collapsed: { 'needs-you': false, running: false, watching: false }, watchShown: 6, unread: {}, fresh, now: DEMO_NOW });
  assert.match(q, /^<button type="button" class="act ghost narrow-only" data-act="po-overview"/);
  assert.match(overview(), /class="act ghost narrow-only" data-act="po-tracker"/);
  assert.match(PO_CSS, /\.narrow-only \{ display: none; \}/, 'hidden by default');
  assert.match(PO_CSS, /@media \(max-width: 760px\) \{ \.narrow-only \{ display: inline-flex;/, 'shown only at the shipped 760 px breakpoint');
  assert.match(COCKPIT_CSS, /@media \(max-width: 760px\) \{[^@]*\.panes \{ grid-template-columns: minmax\(0, 1fr\); \}/, 'the narrow column is minmax(0, 1fr): a long one-line row is cut by its own ellipsis, it does not stretch the column past the window');
  // the page script: the Overview button shows the focus column and posts "back" (nothing selected = the Overview); the Tracker button only switches the column
  const page = renderCockpit({ queue: { items: [], ignoredCount: { prs: 0, tickets: 0 }, needsYou: 0, counts: { 'needs-you': 0, running: 0, watching: 0, backlog: 0 }, ignoreErrors: [] }, filter: 'all', query: '', showIgnored: false, top: { mode: 'po', sidecar: 'up', autonomous: false, unread: 0, version: '2.3.0' }, now: DEMO_NOW, unread: {} } as never);
  assert.match(page, /if \(act === 'po-overview'\) \{ showFocusColumn\(true\); post\(\{ type: 'back' \}\); return; \}/);
  assert.match(page, /if \(act === 'po-tracker'\) \{ showFocusColumn\(false\); return; \}/);
});

test('a created ticket\'s Classification: Priority and Epic are one-line pickers whose chevron cannot wrap (labels may hold several chips)', () => {
  const html = renderPoFocus({ item: bill14(), detail: { ...demoQuestionDetail(), epic: 'SHOP-9 Guest checkout with a very long epic name that does not fit', priority: 'High', labels: ['billing'] }, tab: 'class', options: optionsFor(bill14()), lists: { project: 'BILL', lists: demoLists('BILL') } } as never);
  assert.match(html, /<button type="button" class="pick one"[^>]*data-act="po-pick" data-data="open" data-id="priority"><span class="pv">High<\/span><span class="u-end">/);
  assert.match(html, /<button type="button" class="pick one" title="SHOP-9 Guest checkout[^"]*"[^>]*data-id="epic"><span class="pv">SHOP-9 Guest checkout/, 'the whole epic is the tooltip');
  assert.match(html, /<button type="button" class="pick"[^>]*data-id="labels"><span class="lab t\d">/, 'labels may hold several chips and wrap');
  assert.match(PO_CSS, /\.pick\.one \.k, \.pick\.one \.u-end \{ flex: none; \}/);
  assert.match(PO_CSS, /\.pick\.one \.pv \{[^}]*text-overflow: ellipsis/);
});

test('"Filled from chat" says how long ago, as the frames word it ("Filled from chat · just now"); the text of what changed is its title', () => {
  const now = 1_000_000_000;
  assert.equal(filledAge(now - 20_000, now), 'just now');
  assert.equal(filledAge(now - 5 * MIN, now), '5 m ago');
  assert.equal(filledAge(now - 3 * 60 * MIN, now), '3 h ago');
  assert.equal(filledAge(now + 5000, now), 'just now', 'a clock a little ahead is still just now');
  assert.equal(filledTag({ key: 'SHOP-33', text: 'Criterion 2 changed.', at: now - 20_000 }, now), '<span class="chip" title="Criterion 2 changed.">Filled from chat · just now</span>');
  assert.match(filledTag({ key: 'k', text: '<b>x</b>', at: now }, now), /title="&lt;b&gt;x&lt;\/b&gt;"/, 'escaped');
});

const poEntry = (id: string, key: string, text: string, ageMs: number): NotifyEntry =>
  ({ id, at: DEMO_NOW - ageMs, lastAt: DEMO_NOW - ageMs, type: 'mentioned', types: ['mentioned'], tone: 'info', text, lines: [text], lineAts: [DEMO_NOW - ageMs], count: 1, item: key, title: key, actions: [], read: false }) as unknown as NotifyEntry;

test('the tray in PO mode is the frame\'s line: badge, key, what happened, the ticket\'s pill, the age, the ticket\'s title under it; "Unread · 2 tickets"; Dev mode keeps Dev\'s line', () => {
  const d = demoSurface();
  const entries = [poEntry('n1', 'BILL-14', 'G. Hopper asks: Round each line?', 9 * MIN), poEntry('n2', 'SHOP-41', 'QA moved SHOP-41 to Pending', 2 * MIN)];
  const items = d.surface.trayItems();
  const po = renderTray(trayOf(entries, items, DEMO_NOW, 'po'));
  assert.match(po, /Unread · 2 tickets/);
  assert.equal((po.match(/class="ti tip"/g) ?? []).length, 2);
  assert.match(po, /<span class="proj">BI<\/span><span class="tb"><span class="tl"><span class="k mono">BILL-14<\/span><span class="w">G\. Hopper asks: Round each line\?<\/span><span class="pill">Reply<\/span><\/span><span class="sub">Invoice rounding on part payments<\/span><\/span><span class="a">9m<\/span>/);
  assert.match(po, /<span class="pill">Decide<\/span>/, 'SHOP-41 carries its own pill');
  assert.doesNotMatch(po, /class="tbtn"[^>]*data-act="n-action"/, 'no Dev action button on a PO line: the pill says what it needs');
  const dev = renderTray(trayOf(entries, items, DEMO_NOW));
  assert.doesNotMatch(dev, /class="ti tip"/);
  assert.match(dev, /Unread · 2 items/);
  // a notification whose ticket is not on the tracker keeps the plain line, even in PO mode
  const orphan = renderTray(trayOf([poEntry('n3', 'ZZZ-1', 'Something happened', MIN)], items, DEMO_NOW, 'po'));
  assert.doesNotMatch(orphan, /class="ti tip"/);
  assert.match(orphan, /Unread · 1 item/);
  assert.match(PO_CSS, /\.tray:has\(\.tip\) \.tlist \{ max-height: 350px; \}/, 'five two-line rows fit without scrolling');
});

test('the shipped Dev cockpit keeps KIT.md\'s look: PO mode\'s blue "chosen" chip is scoped to the Board; the Notifications filter chip stays the --s3 chip', () => {
  assert.match(COCKPIT_CSS, /\.fchip\.on \{ background: var\(--s3\); \}/);
  assert.doesNotMatch(COCKPIT_CSS, /\n\.fchip\.on \{[^}]*queue-blue/, 'no unscoped blue rule');
  assert.match(PO_CSS, /\.focus\[data-view="board"\] \.fchip\.on \{[^}]*queue-blue/);
});

test('the PO autonomy page switches are drawn as toggles: the cockpit page carries .pg-tgl with an ON state (it did not, and six switches looked identically off)', async () => {
  const { renderPoAutonomy } = await import('./autonomyView.js');
  const html = renderPoAutonomy({ on: { sync: true, researchFirst: true, exactMatches: false, linkDuplicates: false, settle: false, createWhenConfirmed: false }, stopped: false, log: [] } as never);
  assert.equal([...html.matchAll(/class="pg-tgl on" role="switch" aria-checked="true"/g)].length, 2, 'two on');
  assert.equal([...html.matchAll(/class="pg-tgl" role="switch" aria-checked="false"/g)].length, 4, 'four off');
  assert.match(COCKPIT_CSS, /\.pg-tgl \{ width: 34px; height: 20px;/);
  assert.match(COCKPIT_CSS, /\.pg-tgl\.on \{ background: color-mix\(in srgb, var\(--queue-blue\) 35%, var\(--bg\)\); \}/, 'ON has its own look');
  assert.match(COCKPIT_CSS, /\.pg-tgl\.on:after \{ left: 17px; background: var\(--queue-blue\); \}/);
});

// ---- 2.5.1 (request 18.6): the PO Overview at small widths -------------------------------------------------------------------------------

test('18.6 the Overview board: one card per row below 560 px of the pane (a container query, not the window @media), the counters wrap and keep their labels, kit tokens only', () => {
  const h = overview();
  // The markup the CSS acts on is the shipped one: the card grid and each card's five counters, in the Overview's own `.focus[data-view="overview"]`.
  assert.match(h, /<div class="focus" data-view="overview">/);
  assert.match(h, /<div class="u-g2"><section class="card"/);
  const cards = (h.match(/<section class="card"/g) ?? []).length;
  assert.ok(cards >= 1);
  assert.equal((h.match(/<div class="u-g5">/g) ?? []).length, cards, 'each project card has its five counters');
  for (const label of ['Backlog', 'Ready', 'In progress', 'In review', 'Done']) assert.match(h, new RegExp(`<span class="lbl">${label}</span>`));
  // The pane is the container; the widths named in section 18 (320, 480, 768) all fall on the side of the one threshold they should: 320 and 480 stack, 768 is wider than the pane the card grid gets beside the queue.
  assert.match(PO_CSS, /\.focus\[data-view="overview"\] \{ container-type: inline-size; \}/);
  assert.match(PO_CSS, /@container \(max-width: 560px\) \{ \.focus\[data-view="overview"\] \.u-g2 \{ grid-template-columns: minmax\(0, 1fr\); \} \}/);
  assert.match(PO_CSS, /\.focus\[data-view="overview"\] \.u-g2 \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/, 'two per row while the pane has room, even in a window under the 760 px @media');
  assert.match(PO_CSS, /\.focus\[data-view="overview"\] \.u-g5 \{ grid-template-columns: repeat\(auto-fit, minmax\(96px, 1fr\)\); \}/, 'five in a row when they fit, otherwise a second row; never a cut label');
  assert.match(PO_CSS, /\.focus\[data-view="overview"\] \.tile \.lbl \{[^}]*word-break: keep-all;/);
  // The container rule sits after the window rule and is the more specific one, so the pane wins over the window.
  assert.ok(PO_CSS.indexOf('@container (max-width: 560px) { .focus[data-view="overview"] .u-g2') > PO_CSS.indexOf('@media (max-width: 760px) { .u-g2'));
  // The new block adds no colour literal and no new component class.
  const block = PO_CSS.slice(PO_CSS.indexOf('/* The Overview at small widths.'), PO_CSS.indexOf('/* close-out: the toggle'));
  assert.ok(block.length > 100);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  assert.doesNotMatch(block, /\.(?!focus|u-g2|u-g5|tile|lbl)[a-z][\w-]*\s*\{/, 'only the kit classes that already exist');
});
