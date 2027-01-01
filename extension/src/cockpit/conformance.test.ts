// UI conformance: the cockpit's STRUCTURE matches the approved design (design/2.0/Main.dc.html and BacklogFocus.dc.html).
// Pure render checks on invented data; the real-window screenshots are in scripts/e2e/features-ui.mjs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue, PIPELINE_STAGES } from '../queue/states.js';
import type { TicketStory } from '../acceptance/story.js';
import { buildFocus } from './focus.js';
import type { WorkRecord } from './ledger.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COCKPIT_CSS as CSS, renderQueue, renderTopLeft, renderTopRight, renderFocusRegion } from './render.js';
import { startViewOf } from './startControl.js';
import { assertWired } from '../testWired.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const queue = buildQueue({
  now: NOW,
  me: { github: 'alice-dev', jira: 'alice-dev' },
  tickets: [
    { key: 'ABC-2', summary: 'Mine, in progress', status: 'In Progress', assignee: 'alice-dev', reporter: 'rita' },
    { key: 'ABC-3', summary: 'Backlog one', status: 'To Do', assignee: null, reporter: 'rita', priority: 'High' },
  ],
  runs: [{ id: 'adhoc-1', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #1' }, { key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'decision', stage: 'Commit & Push' }, { key: 'ABC-5', title: 'Another run', status: 'running', stage: 'Tests' }],
});

test('top bar: brand with no subtitle, a Dev/PO segmented toggle with the active one filled and inert', () => {
  const html = renderTopLeft({ mode: 'dev', sidecar: 'up', autonomous: false, unread: 0, version: '2.0.0' });
  assert.match(html, /<span class="brand">J\.O\.B\.S<\/span>/);
  assert.doesNotMatch(html, /Just One Built-in System/);
  assert.match(html, /class="segmode"[\s\S]*<button type="button" class="on" data-act="mode" data-data="dev" aria-pressed="true" disabled>Dev<\/button><button type="button" class="" data-act="mode" data-data="po" aria-pressed="false" title="Switch to PO mode">PO<\/button>/);
});

test('top bar: chips (sidecar lamp, autonomous, a bell with the count), a red Stop all, the cog last; no Credits or Context chip', () => {
  const html = renderTopRight({ sidecar: 'up', autonomous: false, unread: 3, version: '2.0.0', creditsNum: { used: 38, cap: 140 }, context: { text: 't', near: false, used: 41_000, cap: 100_000 } });
  assert.match(html, /tchip lamp up[\s\S]*Sidecar/);
  assert.match(html, /Autonomous off/);
  assert.doesNotMatch(html, />Credits</);
  assert.doesNotMatch(html, />Context</);
  assert.match(html, /<svg[^>]*>[\s\S]*<\/svg><span class="cnt">3<\/span>/);
  assert.doesNotMatch(html, />Bell</);
  assert.match(html, /class="chip-btn danger" data-act="stop"/);
  assert.match(html, /<button type="button" class="cog" data-act="config"[^>]*>(?:(?!<button)[\s\S])*<\/button>$/);
});

test('top bar: the bell chip sits before Stop all, has no count span at 0, is highlighted while the tray is open, and says so for assistive tech', () => {
  const closed = renderTopRight({ sidecar: 'up', autonomous: false, unread: 0, version: '2.2.0' });
  assert.match(closed, /data-act="bell"[\s\S]*data-act="stop"[\s\S]*data-act="config"/);
  assert.doesNotMatch(closed, /class="cnt"/);
  assert.match(closed, /aria-label="Notifications, none unread"/);
  assert.match(closed, /aria-expanded="false"/);
  const open = renderTopRight({ sidecar: 'up', autonomous: false, unread: 7, version: '2.2.0', tray: true });
  assert.match(open, /class="jobs-bell on" data-act="bell" aria-haspopup="dialog" aria-expanded="true"/);
  assert.match(open, /<span class="cnt">7<\/span>/);
  assert.match(CSS, /\.jobs-bell \{[^}]*justify-content: center/);
  assert.match(CSS, /\.jobs-bell\.on \{ background: var\(--s3\)/);
  assert.match(CSS, /\.jobs-bell \.cnt \{[^}]*font-weight: 600/);
});

// Changed ON PURPOSE: J.O.B.S's own page at its Autonomous mode card, not VS Code's settings editor. the card moved to the Agents screen.
test('the Autonomous chip opens the J.O.B.S Agents screen at the Autonomous mode card, not a drop-down and not VS Code\'s settings editor', () => {
  const panel = readFileSync(join(__dirname, 'panel.ts'), 'utf8');
  assertWired(panel, ['autonomous', 'jobs.openAgents', 'autonomy']);
  assert.doesNotMatch(panel.slice(panel.indexOf("case 'autonomous':"), panel.indexOf("case 'autonomous':") + 600), /'jobs\.openSettings', \{ section: 'autonomy' \}/);
  assert.doesNotMatch(panel.slice(panel.indexOf("case 'autonomous':"), panel.indexOf("case 'autonomous':") + 600), /workbench\.action\.openSettings/);
  // The switch is shown at once and the clicked mode is what is asked for
  assertWired(panel, ['mode', 'jobs.toggleMode']);
});

test('queue: a full-width freshness button, a segmented All/Tickets/PRs/Backlog, labelled groups, compact rows with a dot, key + meta over the title', () => {
  const html = renderQueue({ queue, filter: 'all', query: '', showIgnored: false, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2' }, now: NOW });
  assert.ok(html.startsWith('<button type="button" class="fresh '), 'the freshness line is first');
  assert.match(html, /<div class="tabsq" role="group"[^>]*><button[^>]*>All<\/button><button[^>]*>Tickets<\/button><button[^>]*>PRs<\/button><button[^>]*>Backlog<\/button>/);
  assert.match(html, /<section class="qgrp"><div class="grp needs-you\b|<div class="grp running"><h3>Running<\/h3><span class="n">3<\/span>/);
  assert.match(html, /<i class="dot" aria-hidden="true"><\/i><span class="rb"><span class="rk"><span class="k mono">ABC-2<\/span><span class="m">[^<]*<\/span><\/span><span class="t">Mine, in progress<\/span><\/span>/);
  assert.doesNotMatch(html, /Updated just now<\/span>.*class="ftab/s, 'the freshness text is not beside the tabs any more');
});

test('pill semantics: Pending Start for my ticket J.O.B.S has not started (2026-10-22), the stage pill for a run, Ongoing only for ad-hoc work', () => {
  const pill = (key: string) => queue.items.find((i) => i.key === key)!.state;
  assert.equal(pill('ABC-2'), 'Pending Start');
  assert.equal(pill('ABC-5'), 'Testing');
  assert.equal(pill('adhoc-1'), 'Ongoing');
});

const record: WorkRecord = { id: 'ABC-4', kind: 'run', key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'decision', gateText: 'Commit 2 files to the ticket branch?', stage: 'Commit & Push', startedAt: NOW - 1000, updatedAt: NOW, branch: 'feature/ABC-4-a-run' };

test('focus, a ticket in progress: key + UPPERCASE meta, title, branch, worktree line, Open in chat / Jira, 10 stages, the decision card, the tabs', () => {
  const item = queue.items.find((i) => i.key === 'ABC-4')!;
  const html = renderFocusRegion({ queue, filter: 'all', query: '', showIgnored: false, selected: item.id, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2' }, now: NOW, focus: buildFocus({ item, now: NOW, record }) });
  assert.match(html, /<section class="card fcard">/);
  assert.match(html, /<span class="mono key">ABC-4<\/span><span class="lbl">ABC · [^<]*<\/span>/);
  assert.match(html, /<p class="mono hbranch">feature\/ABC-4-a-run<\/p><p class="mono hwt">worktree/);
  assert.match(html, /<div class="fbtns"><button[^>]*data-act="chat-open"[^>]*>Open in chat<\/button>/);
  assert.equal((html.match(/<li class="stage /g) ?? []).length, PIPELINE_STAGES.length, 'the bar draws whatever stage list the model gives (Stage M changes the list only)');
  assert.match(html, /<li class="stage done( rw)?"[^>]*><i[^>]*><\/i><span>Research<\/span>/);
  assert.match(html, /<section class="decision tone-yellow"><p class="dl"><i class="dot"[^>]*><\/i><span class="lbl tl">Needs you<\/span><\/p><p class="dq">Commit 2 files to the ticket branch\?<\/p>/);
  assert.match(html, /<section class="card tabscard"><nav class="tabs"/);
});

const STORY = {
  key: 'ABC-3', summary: 'Backlog one', type: 'Story', status: 'To Do', reporter: 'rita', assignee: null, description: 'As an operator, I want logs.',
  criteria: { key: 'ABC-3', empty: false, source: 'field', tag: { label: 'from Jira field', trust: 'ticket' }, confidence: 1, confidenceLevel: 'high', headline: 'h', rows: [{ id: 'c1', text: 'Each request logs its route', questions: [] }], generalQuestions: [], looked: [], actions: { propose: false, needsConfirmation: false } },
  beforeYouStart: [{ id: 'h1', kind: 'not-refined', level: 'info', size: 'normal', text: 'Not checked yet' }],
} as unknown as TicketStory;

test('focus, a backlog ticket: header card with the blue Start button (label left, mark right), then Story, Acceptance criteria, Before you start', () => {
  const item = queue.items.find((i) => i.key === 'ABC-3')!;
  const html = renderFocusRegion({ queue, filter: 'all', query: '', showIgnored: false, selected: item.id, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2' }, now: NOW, focus: buildFocus({ item, now: NOW, start: startViewOf('assign'), story: STORY }) });
  assert.match(html, /<button type="button" class="start assign" data-act="start-click" data-phase="assign"><span class="lab">Assign to me<\/span><span class="mark"/);
  assert.match(html, /data-act="refine-dev"[^>]*>Refine</);
  assert.match(html, /data-act="open-jira"/);
  assert.doesNotMatch(html, /data-act="chat-open"/, 'no chat button before the work starts');
  assert.match(html, /One button, two clicks in the same place/);
  assert.match(html, /<section class="card story"><span class="lbl">Story<\/span>/);
  assert.match(html, /<span class="lbl">Acceptance criteria<\/span><span class="chip"[^>]*>from Jira field<\/span>/);
  assert.match(html, /<ol class="crit"><li class="ticket"><span class="n mono">1<\/span>/);
  assert.match(html, /<span class="lbl">Before you start<\/span><button[^>]*data-act="double-check"[^>]*>Double-check before starting<\/button>/);
  assert.match(html, /<li class="hint tone-grey"><i class="dot"/);
});

test('The budget and ITSM refresh on the same triggers as PRs and tickets (open, focus, the feed\'s poll, Refresh), each in its own controller, never awaited by the others', () => {
  const panel = readFileSync(join(__dirname, 'panel.ts'), 'utf8');
  for (const t of ['open', 'focus']) for (const r of ['prsRefresh', 'itsmRefresh', 'budgetRefresh']) assert.match(panel, new RegExp(`void ${r}\\.trigger\\('${t}'\\)`), `${r} on ${t}`);
  assert.match(panel, /onInboxPoll\(\(manual\) => void budgetRefresh\.trigger/);
  assert.match(panel, /onInboxPoll\(\(manual\) => void itsmRefresh\.trigger/);
  assert.match(panel, /Promise\.allSettled\(\[prsRefresh\.trigger\('manual'\), ticketsRefresh\.trigger\('manual'\), itsmRefresh\.trigger\('manual'\), budgetRefresh\.trigger\('manual'\)\]\)/, 'Refresh starts all four at once');
});

// CHANGELOG 2.4.2: a PO chip and the Start button share the class name `lab`, and the chip's dark ground showed through. Whatever rule is added later, the one that wins must draw plain text.
test('the label of Start is plain text in the button, never a chip', () => {
  const rules = [...CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, sel, body]) => sel!.split(',').map((s) => ({ sel: s.trim(), body: body! })));
  const win = (prop: string): string | undefined => {
    let best: { w: number; v: string } | undefined;
    for (const r of rules) {
      if (!/^(?:button)?(?:\.start(?:\.\w+)?\s+)?(?:span)?\.lab$/.test(r.sel)) continue;
      const v = [...r.body.matchAll(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'g'))].at(-1)?.[1]?.trim();
      const w = (r.sel.match(/\./g) ?? []).length;
      if (v !== undefined && (!best || w >= best.w)) best = { w, v };
    }
    return best?.v;
  };
  assert.deepEqual([win('background'), win('color'), win('padding')], ['none', 'inherit', '0']);
});
