//

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { COCKPIT_CSS, renderCockpit, renderConfig, renderFocusRegion, renderGroup, renderQueue, renderRow, renderTopRight, SCRIPT } from './render.js';
import { DEMO_NOW, demoDigest, demoEntries, demoQueue } from './notifyDemo.js';
import { renderNotifications, renderTray, renderWhatHappened } from './notifyRender.js';
import { trayOf, unreadCounts, unreadOfItem, wholeOf } from './notifyView.js';
import { groupByTicket } from './model.js';
import type { CockpitViewState } from './render.js';
import type { QueueItem } from '../queue/states.js';

const queue = demoQueue();
const entries = demoEntries();
const top: CockpitViewState['top'] = { mode: 'dev', sidecar: 'up', autonomous: false, unread: 7, version: '2.2.0' };
const base: CockpitViewState = { queue, filter: 'all', query: '', showIgnored: false, top, now: DEMO_NOW, unread: unreadCounts(entries) };

test('the tray: a dialog under the bell, a header with the item count, a line per item with key, what, age and at most one action, and the footer', () => {
  const html = renderTray(trayOf(entries, queue.items, DEMO_NOW));
  assert.match(html, /^<div class="tray" id="tray" role="dialog" aria-label="Unread notifications">/);
  assert.match(html, /Unread · 7 items/);
  assert.match(html, /Esc closes/);
  assert.equal((html.match(/class="ti"/g) ?? []).length, 7);
  assert.equal((html.match(/class="tbtn"/g) ?? []).length, 5, 'five lines carry an action');
  for (const label of ['Re-check', 'Validate', 'Review', 'Reply', 'Merge']) assert.match(html, new RegExp(`class="tbtn"[^>]*>${label}</button>`));
  assert.match(html, /<span class="k mono">PR #45<\/span><span class="w">CI failed · 2 checks<\/span><span class="a">2m<\/span>/);
  assert.match(html, /data-act="n-read-all">Mark all read</);
  assert.match(html, /data-act="n-see-all">See all →</);
  assert.match(html, /data-act="n-action"[^>]*data-data="dispatch-review"/, 'the quick action carries the service button id');
  assert.match(html, /data-act="n-action"[^>]*data-data="focus"/, 'a focus action lands on the item');
  assert.doesNotMatch(html, /<button[^>]*>Merge<\/button>[^]*data-act="merge"/, 'the tray never carries a merge control of its own');
});

test('the tray, nothing unread: "All caught up", Mark all read is off, See all stays', () => {
  const html = renderTray(trayOf(entries.map((n) => ({ ...n, read: true })), queue.items, DEMO_NOW));
  assert.match(html, /Unread · none/);
  assert.match(html, /All caught up/);
  assert.match(html, /Things that need you will toast and land here/);
  assert.match(html, /data-act="n-read-all" disabled>/);
  assert.match(html, /data-act="n-see-all"/);
  assert.doesNotMatch(html, /class="ti"/);
});

test('the whole view: Back, Clear, search, the tone chips with counts, the digest, day groups with unread rows, the merged-event pill', () => {
  const entries = demoEntries('whole');
  const model = wholeOf(entries, queue.items, { filter: 'all', query: '', selected: entries[0]!.id }, DEMO_NOW);
  const html = renderNotifications(model, demoDigest(entries));
  assert.match(html, /data-act="n-back"[^>]*>← Back</);
  assert.match(html, /<summary>Clear ▾<\/summary>/);
  assert.match(html, /data-act="n-clear-read"/);
  assert.match(html, /data-act="n-clear-all"/);
  assert.match(html, /<input id="nsearch" type="search" placeholder="Search key, repo, text"/);
  assert.match(html, /class="fchip on"[^>]*data-data="all"[^>]*>All <span class="n">24<\/span>/);
  assert.match(html, /data-data="needs_you"[^>]*>[^]*Needs you <span class="n">4<\/span>/);
  assert.match(html, /Updates <span class="n">20<\/span>/);
  assert.doesNotMatch(html, /J\.O\.B\.S did this/, '18.4: no third group; what J.O.B.S did sits under Updates');
  assert.doesNotMatch(html, /data-data="autonomous"/);
  assert.match(html, /Since you were away/);
  assert.match(html, /data-act="n-dismiss-digest">Dismiss</);
  assert.match(html, /<span class="lbl">Today<\/span>/);
  assert.match(html, /<span class="lbl">Yesterday<\/span>/);
  assert.match(html, /class="nr un sel"[^>]*data-act="n-select"/, 'the selected, unread row');
  assert.match(html, /<span class="pill" title="3 events">3<\/span>/);
  assert.equal((html.match(/class="nr un/g) ?? []).length, 5, 'five unread rows');
  assert.match(html, /<div class="sub">acme\/api · Trim the access log<\/div>/);
  const none = renderNotifications(wholeOf(entries, queue.items, { filter: 'all', query: 'zzzz' }, DEMO_NOW), undefined);
  assert.match(none, /Nothing matches\./);
  assert.doesNotMatch(none, /Since you were away/, 'no digest when there is nothing to say');
});

test('the whole view with nothing at all: the empty state names the 30 days, with the Back control and a way back', () => {
  const html = renderNotifications(wholeOf([], queue.items, { filter: 'all', query: '' }, DEMO_NOW), undefined, 30);
  assert.match(html, /Nothing yet/);
  assert.match(html, /Notifications from the last 30 days appear here, even after you read them\./);
  assert.match(html, /data-act="n-back"[^>]*>Back to the queue</);
  assert.match(html, /← Back/);
  assert.doesNotMatch(html, /Since you were away/);
});

test('the queue signal: a row with unread has the blue marker class and bold key, a count when 2 or more, none for a row with nothing unread', () => {
  const html = renderQueue(base);
  const row = (key: string): string => html.split('<div class="row ').find((p) => p.includes(`<span class="k mono">${key}</span>`)) ?? '';
  assert.match(row('PR #45'), /^[^"]*\bun\b/, 'PR #45 has unread');
  assert.doesNotMatch(row('PR #38'), /^[^"]*\bun\b/, 'PR #38 has none');
  assert.deepEqual([...html.matchAll(/<span class="ub" title="(\d+) unread notifications">/g)].map((m) => m[1]), ['2', '3'], 'ABC-12 has two unread, ABC-23 three; a row with one carries the dot only');
  assert.match(COCKPIT_CSS, /\.row\.un::before, \.nr\.un::before \{[^}]*background: var\(--queue-blue\)/);
  assert.match(COCKPIT_CSS, /\.row\.un \.k, \.nr\.un \.k \{ font-weight: 600; \}/);
  assert.match(COCKPIT_CSS, /\.row \.ub \{[^}]*color: var\(--queue-blue\)/);
  assert.match(renderRow(queue.items[0]!, false, 3), /<span class="ub" title="3 unread notifications">3<\/span>/);
  assert.doesNotMatch(renderRow(queue.items[0]!, false, 1), /class="ub"/);
});

test('a collapsed ticket carries the unread of its PRs and of the ticket (one record), and its count', () => {
  const api = 'ghe.example.test/acme/api';
  const pr = (n: number): QueueItem => ({ ...queue.items.find((i) => i.key === '#45')!, id: `${api}#${n}`, key: `#${n}`, ref: { repo: api, number: n } });
  const group = groupByTicket([pr(60), pr(61)], { [`${api}#60`]: 'ABC-7', [`${api}#61`]: 'ABC-7' }).find((i) => i.kind === 'prgroup')!;
  const counts = unreadCounts(entries.filter((n) => n.item.endsWith('#45')).map((n) => ({ ...n, item: `${api}#60` })).concat(entries.filter((n) => n.item === 'ABC-12').map((n) => ({ ...n, item: 'ABC-7' }))));
  assert.equal(unreadOfItem(group, counts), 3, 'one on its PR, two on the ticket');
  const html = renderGroup(group, undefined, false, counts);
  assert.match(html, /class="row prgroup [^"]*\bun\b/);
  assert.match(html, /<span class="ub" title="3 unread notifications">3<\/span>/);
});

test('the bell opens the tray: the cockpit page has the tray host, Esc and an outside click close it, the whole view marks the body', () => {
  const closed = renderCockpit(base);
  assert.match(closed, /<div id="trayhost"><\/div>/);
  const open = renderCockpit({ ...base, top: { ...top, tray: true }, tray: trayOf(entries, queue.items, DEMO_NOW) });
  assert.match(open, /<div id="trayhost"><div class="tray" id="tray"/);
  assert.match(SCRIPT, /e\.key === 'Escape' && document\.querySelector\('#trayhost \.tray'\)/);
  assert.match(SCRIPT, /post\(\{ type: 'notify', op: 'tray-close' \}\)/);
  assert.match(SCRIPT, /document\.addEventListener\('mousedown'/);
  assert.match(SCRIPT, /closest\('\.tray'\) \|\| e\.target\.closest\('\[data-act="bell"\]'\)/, 'a click on the tray or on the bell itself is not "outside"');
  assert.match(SCRIPT, /if \(act === 'bell'\) \{ post\(\{ type: 'notify', op: 'tray-toggle' \}\); return; \}/);
  assert.match(SCRIPT, /n-select' \|\| act === 'n-open'[^}]*showFocusColumn\(true\)/, 'a row opens the focus pane over the list on a narrow window');
  assert.match(SCRIPT, /nsearch/, 'the whole view\'s search keeps its focus across a redraw');
  const whole = renderCockpit({ ...base, nview: { model: wholeOf(entries, queue.items, { filter: 'all', query: '' }, DEMO_NOW), digest: demoDigest(entries) } });
  assert.match(whole, /<body class="cockpit nview"/);
  assert.match(whole, /<aside class="queue" id="queue" aria-label="Queue"><div class="nhead">/);
  assert.match(open, /aria-expanded="true"/);
});

test('the tray is narrow-aware: 360px wide, right-aligned under the bell, never wider than the window', () => {
  assert.match(COCKPIT_CSS, /\.tray \{[^}]*width: 360px; max-width: calc\(100vw - 24px\)/);
  assert.match(COCKPIT_CSS, /@media \(max-width: 760px\) \{ \.tray \{ right: var\(--tray-right, 12px\); \} \}/);
  assert.match(COCKPIT_CSS, /\.tray \{[^}]*position: fixed/);
});

test('the focus pane in the whole view: "Nothing selected" until a notification is chosen, then the item with "What happened" under it', () => {
  const empty = renderFocusRegion({ ...base, nview: { model: wholeOf(entries, queue.items, { filter: 'all', query: '' }, DEMO_NOW) } });
  assert.match(empty, /Nothing selected/);
  assert.match(empty, /Pick a notification and its item opens here\./);
  const w = { lines: [{ at: '14:06', text: 'CI started on 3 checks' }, { at: '14:11', text: 'unit failed' }], read: 3 };
  const html = renderWhatHappened(w);
  assert.match(html, /What happened · from this notification/);
  assert.match(html, /<span class="tm mono">14:06<\/span><span class="rt">CI started on 3 checks<\/span>/);
  assert.match(html, /Opening this item marked its 3 notifications read\./);
  assert.match(renderWhatHappened({ lines: [{ at: '', text: 'x' }], read: 1 }), /marked its 1 notification read\./);
  assert.match(renderWhatHappened({ lines: [{ at: '', text: 'x' }], read: 0, gone: 'This item is no longer in the queue.' }), /no longer in the queue/);
  const both = renderFocusRegion({ ...base, nview: { model: wholeOf(entries, queue.items, { filter: 'all', query: '' }, DEMO_NOW) }, notifFocus: w });
  assert.match(both, /Nothing selected[^]*What happened|What happened/, 'with only the strip (the item left the queue) there is still something to read');
});

test('the Configuration sheet: Home is gone, Commands (the palette) takes its place', () => {
  const html = renderConfig({ changed: 2, expose: 'off', version: '2.2.0' });
  assert.doesNotMatch(html, /data-data="home"/);
  assert.match(html, /data-data="commands"[^>]*>[^]*Every J\.O\.B\.S command, in the command palette/);
  const cards = [...html.matchAll(/data-act="cfg" data-data="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cards, ['settings', 'setup', 'configure-chat', 'agents', 'mechanism', 'expose', 'commands', 'about']);
});

test('the top bar: the bell shows the amber count only above 0 and the tray state', () => {
  const html = renderTopRight({ ...top, unread: 0 });
  assert.doesNotMatch(html, /class="cnt"/);
  assert.match(renderTopRight({ ...top, unread: 12, tray: true }), /class="jobs-bell on"[^>]*aria-expanded="true"[^>]*aria-label="Notifications, 12 unread"/);
});

test('the notification CSS is from the 2.1 tokens: no colour literal and no border', () => {
  const css = fs.readFileSync(path.join(__dirname, 'notifyRender.ts'), 'utf8');
  assert.doesNotMatch(css.split('export const NOTIFY_CSS')[1]!.split('// ----')[0]!, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
});

test('The Configuration menu\'s Agents hint says who does each step and what runs without asking', () => {
  const html = renderConfig({});
  assert.match(html, /data-data="agents"[^>]*>[^]*Who does each step, and what runs without asking/);
  assert.doesNotMatch(html, /The agents J\.O\.B\.S sees and uses/);
});
