// S1: the PO cockpit's pure render functions, checked on their HTML: structure and order of the frames, the 13-pill closed set, button sizes (KIT.md),
// the disabled-with-a-reason buttons of later stages, tag colours, and that every dynamic string is escaped.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshness } from '../../viewers/refresh.js';
import { tagHueIndex } from '../tagHue.js';
import { optionsFor } from '../tracker/options.js';
import { TRACKER_PILLS } from '../tracker/pill.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PO_CSS } from './css.js';
import { demoChangeDetail, demoCounts, demoQuestionDetail, demoResearchDetail, demoTracker, demoWatchingDetail, DEMO_NOW } from './demo.js';
import { agoLabel, badgeOf, LATER, renderPoFocus, renderPoOverview, renderPoQueue, tagChip, type PoQueueState } from './render.js';
import type { PoDetail } from './types.js';

const fresh = freshness({ busy: false, lastUpdated: DEMO_NOW - 60_000 }, DEMO_NOW);
const queueState = (over: Partial<PoQueueState> = {}): PoQueueState => ({ view: demoTracker(), query: '', collapsed: { 'needs-you': false, running: false, watching: false }, watchShown: 6, unread: {}, fresh, now: DEMO_NOW, ...over });
const item = (key: string) => [...demoTracker().needsYou, ...demoTracker().running, ...demoTracker().watching].find((i) => i.key === key)!;
const focus = (key: string, detail: PoDetail | undefined, over: Record<string, unknown> = {}) => renderPoFocus({ item: item(key), ...(detail ? { detail } : {}), tab: 'activity', options: optionsFor(item(key)), ...over });

test('M1 tracker: the freshness line leads, then Needs you, Running, Watching with their counts; rows carry badge, key, detail, title and one of the 13 pills', () => {
  const html = renderPoQueue(queueState());
  assert.ok(html.indexOf('class="fresh') < html.indexOf('Needs you'), 'Refresh is the head of the column');
  assert.match(html, /data-act="refresh"/);
  const heads = [...html.matchAll(/<h3>([^<]+)<\/h3><span class="n[^"]*">(\d+)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(heads, ['Needs you 11', 'Running 5', 'Watching 41']);
  const pills = new Set([...html.matchAll(/<span class="pill">([^<]+)<\/span>/g)].map((m) => m[1]));
  for (const p of pills) assert.ok((TRACKER_PILLS as readonly string[]).includes(p!), `${p} is one of the 13`);
  assert.ok(pills.size >= 10);
  assert.match(html, /<span class="proj">BI<\/span><span class="k mono">BILL-14<\/span><span class="m">G\. Hopper asks/);
  assert.match(html, /class="row tone-red[^"]*"[^>]*>\s*<i class="dot"/, 'urgency dot + tone');
  assert.equal(badgeOf('SHOP'), 'SH');
  assert.equal(badgeOf('Ticket #7'), '··', 'a draft number is not a project');
});

test('M1 tracker: Watching is collapsible with its count; open it shows 6 and "N more"; one shared selection; unread marker', () => {
  const collapsed = renderPoQueue(queueState({ collapsed: { 'needs-you': false, running: false, watching: true } }));
  assert.match(collapsed, /data-act="po-group" data-data="watching"/);
  assert.doesNotMatch(collapsed, /SHOP-70/);
  const open = renderPoQueue(queueState({ selected: 'needs-you:BILL-14', unread: { 'SHOP-41': 1 } }));
  assert.match(open, /SHOP-70/);
  assert.match(open, /<button type="button" class="more" data-act="po-more">35 more<\/button>/);
  assert.equal([...open.matchAll(/aria-selected="true"/g)].length, 1);
  assert.match(open, /class="row tone-yellow sel"[^>]*data-id="needs-you:BILL-14"/);
  assert.match(open, /class="row tone-yellow un"[^>]*data-id="needs-you:SHOP-41"/);
});

test('M1 tracker: the box narrows rows; nothing configured and nothing read say so', () => {
  assert.doesNotMatch(renderPoQueue(queueState({ query: 'rounding' })), /SHOP-41/);
  assert.match(renderPoQueue(queueState({ query: 'zzz' })), /Nothing matches/);
  assert.match(renderPoQueue(queueState({ view: { ...demoTracker(), needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: true } })), /jobs\.po\.projects/);
  assert.match(renderPoQueue(queueState({ view: undefined })), /Reading your tickets/);
});

test('M1 escaping: every dynamic string is escaped in the tracker, the Overview and the focus panel', () => {
  const evil = '<img src=x onerror=alert(1)>"\'&';
  const t = demoTracker();
  const bad = { ...t.needsYou[3]!, title: evil, detail: evil, key: 'BILL-14', project: 'BILL' };
  const q = renderPoQueue(queueState({ view: { ...t, needsYou: [bad] } }));
  assert.doesNotMatch(q, /<img/);
  assert.match(q, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;/);
  const detail: PoDetail = { ...demoQuestionDetail(), title: evil, labels: [evil], components: [evil], what: evil, why: evil, epic: evil, person: evil, status: evil, projectName: evil, priority: evil, accs: [evil], edge: [{ text: evil, state: 'settled' }], activity: [{ when: evil, who: evil, text: evil, tags: [evil] }], decisions: [{ when: evil, text: evil }], evidence: [{ ref: evil, text: evil }], question: { text: evil, waiting: evil, suggestions: [evil], draft: evil }, impact: evil, research: { looking: evil, where: evil, places: [{ label: evil, detail: evil, state: 'now' }], caution: evil, asker: evil, question: evil } };
  for (const tab of ['what', 'why', 'edge', 'accs', 'class', 'activity', 'decisions', 'evidence'] as const) {
    const html = renderPoFocus({ item: bad, detail, tab, options: optionsFor(bad) });
    assert.doesNotMatch(html, /<img/, tab);
    assert.doesNotMatch(html, /<script/i, tab);
  }
  const ov = renderPoOverview({ projects: [{ key: 'SHOP', name: evil, counts: demoCounts().counts.SHOP!, needYou: 1 }], needYou: 1, filter: evil, sort: 'needs', notice: evil, error: evil });
  assert.doesNotMatch(ov, /<img/);
  assert.doesNotMatch(renderPoFocus({ item: bad, tab: 'what', options: [], busy: evil, message: evil, filled: { key: 'BILL-14', text: evil, area: evil, at: 1 } }), /<img/);
});

test('M2 Overview: a card per project with the five tiles, "N need you", Create issue, New ticket (S2) and New batch (S3) live, Open board disabled with its reason', () => {
  const projects = Object.entries(demoCounts().counts).map(([key, counts]) => ({ key, counts, needYou: key === 'SHOP' ? 6 : 0 }));
  const html = renderPoOverview({ projects, needYou: 6, filter: '', sort: 'needs' });
  assert.equal([...html.matchAll(/<section class="card" data-proj/g)].length, 6);
  assert.match(html, /<span class="num">14<\/span><span class="lbl">Backlog<\/span>/);
  assert.match(html, /6 need you/);
  assert.ok(html.indexOf('data-proj="SHOP"') < html.indexOf('data-proj="BILL"'), 'needs you first');
  const flat = html.replace(/<svg.*?<\/svg>/g, '');
  assert.match(flat, /<button[^>]*data-act="po-new" data-data="SHOP"[^>]*> ?Create issue</, 'a project card\'s Create issue starts a ticket in that project');
  assert.match(flat, /<button[^>]*data-act="po-new"[^>]*> ?New ticket</, 'New ticket starts one');
  assert.doesNotMatch(flat, /<button[^>]*disabled[^>]*> ?(Create issue|New ticket)</);
  // With no project picked the two buttons stay live (a disabled one said nothing): the click asks which projects to follow first.
  const unset = renderPoOverview({ projects: [], needYou: 0, filter: '', sort: 'needs', needsSetup: true }).replace(/<svg.*?<\/svg>/g, '');
  assert.match(unset, /<button[^>]*data-act="po-new"[^>]*title="No PO projects yet: J\.O\.B\.S asks which Jira projects to follow first"[^>]*> ?New ticket</);
  assert.doesNotMatch(unset, /<button[^>]*disabled[^>]*> ?New (ticket|batch)</);
  assert.match(flat, /<button[^>]*data-act="po-new-batch"[^>]*> ?New batch</, 'New batch opens the source box');
  assert.doesNotMatch(flat, /<button[^>]*disabled[^>]*> ?New batch</);
  assert.match(unset, /<button[^>]*data-act="po-new-batch"[^>]*title="No PO projects yet[^"]*"[^>]*> ?New batch</);
  // S4 (on purpose): the Board exists, so Open board is live: it opens that project's Board (it was disabled with "Arrives with the Board" before).
  assert.match(flat, /<button[^>]*data-act="po-board" data-data="open-project" data-id="SHOP"[^>]*> ?Open board</);
  assert.doesNotMatch(flat, /<button[^>]*disabled[^>]*> ?Open board</);
  assert.match(renderPoOverview({ projects, needYou: 6, filter: '', sort: 'key' }), /Sort: Project key/);
  // Sort is a dropdown: the chip opens a menu (on the page), each option names its order, the chosen one is checked.
  const sortPick = /<span class="u-rel sortpick">(.*?)<\/span><button/.exec(flat)?.[1] ?? '';
  assert.match(sortPick, /<button[^>]*class="fchip" data-act="po-sort-open" aria-haspopup="menu" aria-expanded="false"/);
  assert.match(sortPick, /<div class="menu sortmenu" role="menu"[^>]*hidden>/);
  assert.match(sortPick, /class="mi on" role="menuitemradio" aria-checked="true" data-act="po-sort" data-data="needs">Needs you first/);
  assert.match(sortPick, /class="mi" role="menuitemradio" aria-checked="false" data-act="po-sort" data-data="key">Project key/);
  assert.doesNotMatch(renderPoOverview({ projects, needYou: 6, filter: 'bill', sort: 'key' }), /data-proj="SHOP"/);
  assert.match(renderPoOverview({ projects: [], needYou: 0, filter: '', sort: 'needs', needsSetup: true }), /jobs\.po\.projects/);
});

test('M3 focus: the crumb (2.5.4: the one PO crumb, above the header card), the header, lifecycle bar, THEN the decision card in the middle, THEN the tabs; labels and components take tagHueIndex colours', () => {
  const html = focus('BILL-14', demoQuestionDetail());
  const order = ['class="crumb pcrumb"', 'class="card fcard"', 'class="bar"', 'class="decision', 'class="card tabscard"'].map((s) => html.indexOf(s));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((n) => n > 0));
  for (const name of ['billing', 'rounding', 'Billing service']) assert.ok(html.includes(`<span class="lab t${tagHueIndex(name) + 1}">${name}</span>`), name);
  assert.equal(tagChip('Backend'), `<span class="lab t${tagHueIndex('backend') + 1}">Backend</span>`);
  assert.match(html, /What this means/);
  assert.match(html, /data-crumb>[\s\S]*?<span>Overview<\/span>/);
  assert.equal([...html.matchAll(/<li class="stage (done|current|)">/g)].map((m) => m[1]).join(','), 'done,done,current,', 'four stages (Drafts, Refine by Devs, Refined, Ready)');
});

test('M3 buttons: per KIT.md, resolutions primary then plain, Open in chat / Open in Jira ghost, one row-actions row, small only for quick-reply suggestions', () => {
  for (const key of ['BILL-14', 'SHOP-33', 'SHOP-47', 'SHOP-61', 'OPS-2', 'Ticket #7']) {
    const html = focus(key, key === 'SHOP-33' ? demoChangeDetail() : demoQuestionDetail());
    const card = /<section class="decision[\s\S]*?<\/section>/.exec(html)![0];
    assert.equal([...card.matchAll(/class="row-actions"/g)].length, 1, `${key}: one row-actions row`);
    const small = [...card.matchAll(/<button[^>]*class="act small"[^>]*data-act="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(small.every((a) => a === 'po-suggest'), `${key}: .small only on suggestions (${small})`);
    const row = /<p class="row-actions">([\s\S]*?)<\/p>/.exec(card)![1]!.replace(/<svg[\s\S]*?<\/svg> ?/g, '');
    for (const m of row.matchAll(/<button[^>]*class="([^"]*)"[^>]*>([^<]*)</g)) {
      if (/^Open in (chat|Jira)$/.test(m[2]!)) assert.match(m[1]!, /\bghost\b/);
      else assert.doesNotMatch(m[1]!, /\bghost\b|\bsmall\b/);
    }
    const firstRes = /<button[^>]*class="([^"]*)"[^>]*>(?!Open in)/.exec(row);
    if (firstRes) assert.match(firstRes[1]!, /primary|toned/);
  }
  assert.doesNotMatch(focus('Ticket #7', undefined), /Open in Jira/, 'no Jira key, no Open in Jira');
  assert.match(focus('BILL-14', demoQuestionDetail()), /Open in Jira/);
});

test('M3 later stages: Create / Batch are drawn disabled with a reason; S5a: Answer now / Stop on a researching ticket are LIVE buttons', () => {
  const agent = focus('SHOP-47', demoResearchDetail()).replace(/<svg[\s\S]*?<\/svg> ?/g, '');
  // Options of the card's choice, live (not disabled)
  for (const label of ['Answer now', 'Stop']) {
    assert.match(agent, new RegExp(`data-opt-act="po-option" data-opt-data="${label === "Stop" ? "stop" : "answerNow"}"[^>]*data-label="${label}"`));
    assert.doesNotMatch(agent, new RegExp(`<input[^>]*data-label="${label}"[^>]*disabled`));
  }
  const draft = { ...item('Batch #3'), kind: 'draft-ready' as const };
  const batch = renderPoFocus({ item: draft, tab: 'activity', options: optionsFor(draft, { creationCount: 12 }) }).replace(/<svg[\s\S]*?<\/svg> ?/g, '');
  for (const label of ['Create all 12', 'Create selected', 'Create this one']) assert.match(batch, new RegExp(`<label class="dopt off[^"]*" title="Arrives with[^"]*"><input[^>]*data-label="${label}"[^>]*disabled>`));
  assert.match(focus('BILL-14', demoQuestionDetail()).replace(/<svg[\s\S]*?<\/svg> ?/g, ''), /data-act="po-option" data-data="openInChat"[^>]*>Open in chat/);
  assert.match(focus('BILL-14', demoQuestionDetail(), { tab: 'accs' }).replace(/<svg.*?<\/svg>/g, ''), /<button[^>]*disabled[^>]*title="A ticket that is already created[^"]*"[^>]*> Add an ACC/);
  assert.match(focus('BILL-14', demoQuestionDetail(), { tab: 'class' }), /class="pick"[^>]*aria-haspopup="listbox"[^>]*data-act="po-pick" data-data="open" data-id="labels"/);
});

test('M3 research section: drawn from the run when there is one, nothing when there is none', () => {
  const run = focus('SHOP-47', demoResearchDetail());
  assert.match(run, /Looking for: where the postcode is checked before the payment step · now in Confluence, 4 of 5 places/);
  assert.doesNotMatch(run, /class="phase/, 'the header carries no place list: the places are the Research chip of the Progress tab');
  const none = focus('BILL-14', demoQuestionDetail());
  assert.doesNotMatch(none, /class="phases"|Looking for/);
});

test('M3 changed by someone: the agent\'s rows come first, then Approve / Disapprove, then the tabs with the diff', () => {
  const html = focus('SHOP-33', demoChangeDetail(), { tab: 'what' }).replace(/<svg[\s\S]*?<\/svg> ?/g, '');
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('What the agent found') > 0 && at('What the agent found') < at('>Approve<') && at('>Approve<') < at('>Disapprove<') && at('>Disapprove<') < at('class="card tabscard"'));
  assert.ok(at('>History<') < at('>Changed<') && at('>Changed<') < at('>Size<') && at('>Size<') < at('>ACCs<'));
  // ON PURPOSE (S5 finish): the Intent row is drawn now (INTENT_ROW_READY); it never judges the intent itself, it says whether the Why still holds and that the person's OK is needed.
  assert.ok(at('>ACCs<') < at('>Intent<'), 'the Intent row is the fifth row');
  assert.match(html, /<div class="d tone-red">− I want a gift message of up to 140 characters<\/div><div class="a tone-green">\+ I want a gift message of up to 200 characters<\/div>/);
  assert.match(html, /class="dopt[^"]*tone-green"><input[^>]*data-label="Approve"/);
  assert.match(html, /class="dopt[^"]*tone-red"><input[^>]*data-label="Disapprove"/);
});

test('M3 tabs: What, Why, Edge cases, ACCs, Classification, Activity, Decisions, Evidence, with counts; the state tones of an edge case', () => {
  const html = focus('BILL-14', demoQuestionDetail());
  assert.deepEqual([...html.matchAll(/role="tab" class="tab(?: on)?" aria-selected="(?:true|false)" data-act="po-tab" data-data="(\w+)"/g)].map((m) => m[1]), ['what', 'why', 'edge', 'accs', 'class', 'activity', 'decisions', 'evidence']);
  assert.match(html, /Edge cases <span class="muted">2<\/span>/);
  const d = { ...demoQuestionDetail(), edge: [{ text: 'a', state: 'settled' as const }, { text: 'b', state: 'inconclusive' as const }] };
  const edge = focus('BILL-14', d, { tab: 'edge' });
  assert.match(edge, /Refine by Devs/);
  assert.match(edge, /tone-green">Settled/);
  assert.match(edge, /tone-yellow">Inconclusive/);
});

test('M3 nothing invented: with no detail the panel says it is reading, and no validation is claimed without a record', () => {
  assert.match(focus('BILL-14', undefined, { loading: true }), /Reading the ticket/);
  assert.match(focus('BILL-14', undefined, { loading: false }), /could not be read/);
  const { intent: _i, ...none } = demoQuestionDetail();
  assert.doesNotMatch(focus('BILL-14', none, { tab: 'what' }), /You validated it/);
  assert.match(focus('BILL-14', { ...none, intent: { who: 'A. Lovelace', when: '3 d ago', source: 'Typed in Create' } }, { tab: 'what' }), /You validated it · 3 d ago/);
});

test('agoLabel is the frames\' "9 m", "1 h", "3 d"', () => {
  assert.deepEqual([9 * 60_000, 3_600_000, 3 * 86_400_000, 0].map((ms) => agoLabel(DEMO_NOW - ms, DEMO_NOW)), ['9 m', '1 h', '3 d', '1 m']);
});

test('an unfinished ticket\'s card lists what is missing ONCE: the tracker row\'s cut first line is not repeated above the list (2.3.0 close-out)', () => {
  const missing = ['the What section is missing: say what changes for the user, in one or two sentences, so the developers know the outcome they are building towards', 'no acceptance criteria'];
  const thin = { ...demoTracker().needsYou[0]!, id: 'needs-you:WEB-8', group: 'needs-you', kind: 'incomplete', key: 'WEB-8', title: 'Thin ticket', detail: missing.join('; ').slice(0, 140), missing } as Parameters<typeof renderPoFocus>[0]['item'];
  const html = renderPoFocus({ item: thin, tab: 'activity', options: optionsFor(thin) });
  assert.match(html, /What is missing/);
  assert.equal([...html.matchAll(/what section is missing/gi)].length, 1, 'the first missing line appears once (in the list)');
  assert.ok(!html.includes(thin.detail), 'the cut tracker line is not drawn on the card');
});

// ---- the Jira ticket's page in the creation page's parts ----

const READY = (lines: { id: string; state: 'ok' | 'open' }[]) => ({ ready: lines.every((l) => l.state === 'ok'), research: 'run' as const, lines: lines.map((l) => ({ ...l, label: `${l.id} label`, detail: `${l.id} detail` })) }) as never;
const enabledPrimaries = (h: string): string[] => [...h.replace(/<svg.*?<\/svg>/g, '').matchAll(/<button type="button" class="act[^"]*\bprimary\b[^"]*"(?![^>]*disabled)[^>]*>([^<]+)</g)].map((m) => m[1]!);

test('The ticket page header is the creation page\'s: the crumb above it, the kicker, the title with its type chip (not a chip in the row), the chips, the steps; actions top right', () => {
  const h = focus('SHOP-70', demoWatchingDetail());
  assert.match(h, /<div class="focus" data-view="focus" data-id="[^"]+"><nav class="crumb pcrumb" aria-label="Breadcrumb" data-crumb><button type="button" class="quiet pcb" data-act="back"><svg[^>]*>[\s\S]*?<\/svg><span>Overview<\/span><\/button><span class="psep" aria-hidden="true">\/<\/span><span class="here" aria-current="page">SHOP-70<\/span><\/nav><section class="card fcard">/, 'the one PO crumb, above the header card');
  assert.match(h, /<div class="ftrow"><h2 class="ft">Returns policy page copy<\/h2><span class="wty ty-task"[^>]*>Task<\/span><\/div>/);
  assert.doesNotMatch(h, /<span class="chip">Task<\/span>/, 'the type is beside the title, once');
  assert.match(h, /<div class="fbtns"><button[^>]*data-data="openInChat"/);
  assert.match(PO_CSS, /\.focus\[data-view="focus"\] \.lbl, \.focus\[data-view\] \.lbl \{ text-transform: none;/, 'sentence-case labels, as on every PO page');
  assert.equal([...h.matchAll(/<li class="stage[^"]*"/g)].length, 4, 'the lifecycle steps stay as they are (2.5.5: four)');
  assert.doesNotMatch(h, /<li class="stage[^"]* rw"/, 'and are not jumps');
});

test('"What\'s left" on a ticket is the creation page\'s focus panel: its title and one status line, each open check a row with ONE action (the first the primary); the checks that hold are not listed', () => {
  const h = focus('SHOP-70', { ...demoWatchingDetail(), readiness: READY([{ id: 'intent', state: 'open' }, { id: 'research', state: 'open' }, { id: 'blockers', state: 'ok' }, { id: 'classification', state: 'ok' }]) });
  assert.doesNotMatch(h, /data-dor>|<section class="card" data-dor/, 'no full-width card any more');
  assert.match(h, /<div class="wb-body cwrap"><aside class="card wb-side cleft" aria-label="What's left"><h2 class="ctitle">What's left<\/h2><p class="csum" role="status"><i class="dot tone-yellow" aria-hidden="true"><\/i><span>2 checks left before it is ready to develop<\/span><\/p><div class="list"><div class="phases">/);
  assert.match(h, /<\/aside><div class="cmain">[\s\S]*<section class="card tabscard">/, 'the tabs in the main column beside it');
  assert.deepEqual([...h.matchAll(/data-dor-line="([a-z-]+)" data-po-gap/g)].map((m) => m[1]), ['intent', 'research'], 'open checks, in order');
  // On a Jira ticket the intent check's action is Edit What and Why (its Create page confirms them)
  assert.match(h, /data-dor-line="intent"[\s\S]*?<button type="button" class="act primary" data-act="po-edit" data-id="[^"]+">Edit What and Why<\/button>/, 'the first check\'s action, in its row, is the primary');
  assert.equal([...h.matchAll(/data-act="po-edit"/g)].length, 2, 'the check\'s Edit, and the header\'s');
  assert.match(h, /data-dor-line="research"[\s\S]*data-act="po-research" data-data="run"[\s\S]*data-data="skip"/, 'research: Run, Skip, in its row');
  assert.doesNotMatch(h, /data-po-field="skip-reason"/, 'Skip research is one click, no reason box');
  assert.doesNotMatch(h, /cpassed|\d+ done<|blockers label|classification label/, 'no "N done" fold: the panel lists only what is left');
  assert.deepEqual(enabledPrimaries(h), ['Edit What and Why'], 'one primary on the page');
  // Ready is the last of four stages
  const all = focus('SHOP-70', { ...demoWatchingDetail(), stage: 4, readiness: READY([{ id: 'intent', state: 'ok' }, { id: 'research', state: 'ok' }]) });
  assert.match(all, /<i class="dot tone-green" aria-hidden="true"><\/i><span>Ready to develop, and in Ready<\/span><\/p><div class="list">/, 'nothing left and nothing to do');
  assert.doesNotMatch(all, /<div class="phases">|cpassed/, 'nothing left: the status line alone');
  assert.doesNotMatch(focus('SHOP-70', demoWatchingDetail()), /wb-side|ready to develop/i, 'no readiness read: no panel (never a "ready" it did not check)');
});

test('Each open check\'s fix opens where it is closed; with a decision card the card\'s button is the one primary and the panel\'s steps back', () => {
  const h = focus('SHOP-70', { ...demoWatchingDetail(), readiness: READY([{ id: 'research', state: 'open' }, { id: 'edge-cases', state: 'open' }, { id: 'classification', state: 'open' }, { id: 'duplicates', state: 'open' }]) });
  assert.match(h, /class="act toned tone-blue primary oa" data-act="po-research" data-data="run"/, 'research first: Run research leads');
  assert.match(h, /data-dor-line="edge-cases"[\s\S]*?data-act="po-tab" data-data="edge">Write edge cases</);
  assert.match(h, /data-dor-line="classification"[\s\S]*?data-act="po-tab" data-data="class">Set the classification</);
  assert.match(h, /data-dor-line="duplicates"[\s\S]*?data-act="po-tab" data-data="evidence">Show the findings</);
  const asked = focus('BILL-14', { ...demoQuestionDetail(), readiness: READY([{ id: 'research', state: 'open' }]) });
  assert.match(asked, /class="act toned tone-blue oa" data-act="po-research" data-data="run"/, 'the panel\'s Run research is not filled');
  assert.equal(enabledPrimaries(asked).length, 1, 'the decision card holds the one primary');
});

test('A tab\'s content is a creation-page section (card, header line, To fill / Done pill); Activity, Decisions and Evidence share one row: time · who · text · kind', () => {
  const d = { ...demoWatchingDetail(), decisions: [{ when: '2 d', text: 'Kept the 30-day window.' }], evidence: [{ ref: 'E1', text: 'The returns page in Confluence says 30 days.' }] };
  const act = focus('SHOP-70', d);
  assert.match(act, /<div class="csec" data-tab="activity"><div class="csec-h"><span class="gt">Activity<\/span><span class="gs gq">What happened on this ticket<\/span><\/div><div class="cbody"><ul class="rows feed"><li class="lrow"><span class="tm mono">1 h<\/span><span class="lw">K\. Johnson<\/span><span class="rt">Raised the priority to Highest\.<\/span><span class="chip">Change<\/span><\/li>/);
  assert.match(focus('SHOP-70', d, { tab: 'decisions' }), /<li class="lrow"><span class="tm mono">2 d<\/span><span class="rt">Kept the 30-day window\.<\/span><span class="chip">Decision<\/span><\/li>/);
  const ev = focus('SHOP-70', d, { tab: 'evidence' });
  assert.match(ev, /<li class="lrow"><span class="tm mono">E1<\/span><span class="lw">Research<\/span><span class="rt">The returns page in Confluence says 30 days\.<\/span><span class="chip">Evidence<\/span><\/li>/);
  assert.doesNotMatch(ev, /class="qa"/);
  assert.match(focus('SHOP-70', d, { tab: 'what' }), /<span class="gt">What<\/span><span class="gs gq">What should change\?<\/span><span class="pill tone-green">Done<\/span>/);
  assert.match(focus('SHOP-70', d, { tab: 'why' }), /<span class="gt">Why<\/span><span class="gs gq">Why does it matter\?<\/span><span class="pill tone-grey">To fill<\/span>/);
  assert.match(focus('SHOP-70', d, { tab: 'class', lists: { project: 'SHOP' } }), /<div class="csec" data-tab="class">[\s\S]*data-cpick="SHOP-70:priority"/, 'Classification keeps the shared picker');
  assert.match(PO_CSS, /\[data-po-template\] \.tgroup > summary, \.csec > \.csec-h \{/, 'one rule for both pages\' section headers (no second copy)');
});

test('The ticket page keeps its place across a redraw: an opened Activity row and the "passed" fold stay open (the page keeps them by key)', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assert.match(src, /querySelectorAll\('details\.tgroup\[open\], details\.adiff\[open\]\[data-key\]'\)/);
  assert.match(src, /querySelectorAll\('details\.tgroup, details\.adiff\[data-key\]'\)\.forEach\(\(d\) => \{ if \(openGroups\.has\(d\.getAttribute\('data-key'\)\)\) d\.open = true; \}\);/);
  const h = focus('SHOP-33', { ...demoChangeDetail(), activity: [{ when: '9 m', who: 'G. Hopper', text: 'Edited the description', tags: ['Change'], change: { field: 'Description', before: 'a', after: 'b' } }] });
  assert.match(h, /<details class="adiff" data-key="po-adiff-9 m\|G\. Hopper\|Edited the description">/);
});

test('Every check holds: the panel\'s next step is the board menu\'s own "Mark as Ready" (the same act), and none once the ticket is Ready', () => {
  const held = READY([{ id: 'intent', state: 'ok' }, { id: 'research', state: 'ok' }]);
  const h = focus('SHOP-70', { ...demoWatchingDetail(), readiness: held });
  // Mark backlog ready is Mark as Ready; Ready is stage 4
  assert.match(h, /<span>Ready to develop<\/span><\/p><div class="u-row cleft-acts"><button type="button" class="act primary" data-act="po-watch" data-data="stage-many:markBacklogReady" data-id="SHOP-70"[^>]*>Mark as Ready<\/button><\/div>/);
  assert.deepEqual(enabledPrimaries(h), ['Mark as Ready']);
  assert.doesNotMatch(focus('SHOP-70', { ...demoWatchingDetail(), stage: 4, readiness: held }), /markBacklogReady/, 'already Ready: not offered');
  assert.doesNotMatch(focus('SHOP-70', { ...demoWatchingDetail(), readiness: READY([{ id: 'research', state: 'open' }]) }), /markBacklogReady/, 'a check is open: its fix leads instead');
});

test('A PO button is Dev\'s .act at Dev\'s size; .small only on quick-reply chips, .oa only lines up an icon', () => {
  const { readdirSync, statSync } = require('node:fs') as typeof import('node:fs');
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n)) out.push(p);
    }
    return out;
  };
  const offenders: string[] = [];
  for (const f of walk(join(__dirname, '..'))) {
    readFileSync(f, 'utf8').split('\n').forEach((line, n) => {
      const small = /class="act[^"]*\bsmall\b|cls: '[^']*\bsmall\b|'(primary |ghost )?small'/.test(line);
      if (small && !/po-suggest|quick|wb-x/.test(line)) offenders.push(`${f.slice(f.indexOf('src/'))}:${n + 1}`);
    });
  }
  assert.deepEqual(offenders, [], 'Dev-size buttons only');
  const oa = PO_CSS.match(/\.act\.oa \{[^}]*\}/)![0];
  assert.doesNotMatch(oa, /height|padding|border-radius|font-size|font-weight/, '.oa changes no size');
  assert.doesNotMatch(PO_CSS, /\.act\.oa\.(toned|ghost)/, 'no PO-only button tones');
});

test('The ticket header\'s buttons are Dev\'s: the first plain (filled), the rest ghost, words only', () => {
  const h = focus('SHOP-70', demoWatchingDetail());
  assert.match(h, /<div class="fbtns"><button type="button" class="act" data-act="po-option" data-data="openInChat" data-id="watching:SHOP-70">Open in chat<\/button><button type="button" class="act ghost" data-act="po-option" data-data="openInJira" data-id="watching:SHOP-70">Open in Jira<\/button><button type="button" class="act ghost" data-act="po-edit" data-id="watching:SHOP-70"[^>]*>Edit<\/button><\/div>/);
});

test('The Order by chip keeps 6px corners and the 30px tool height wherever it sits, not the round filter pill', async () => {
  const { WATCH_CSS } = await import('../boards/render.js');
  assert.match(PO_CSS, /\.sortpick \.fchip \{ border-radius: 6px; \}/);
  assert.match(WATCH_CSS, /\.sortpick \.fchip, [^{]*\{ display: inline-flex;[^}]*height: 30px;/);
});

test('The Order by chip holds every option, only the chosen one visible', async () => {
  const { renderWatchBoard, WATCH_GROUP_LABEL, WATCH_CSS } = await import('../boards/render.js');
  const { demoBoards } = await import('../boards/demo.js');
  const html = renderWatchBoard({ state: demoBoards(0)[0]!, needs: [], swim: 'priority', filter: '', now: 0 });
  const chip = /data-act="po-sort-open"[^>]*>Order by: <span class="sortlbl">(.*?)<\/span> /.exec(html)?.[1] ?? '';
  assert.equal((chip.match(/<span[^>]*>/g) ?? []).length, Object.keys(WATCH_GROUP_LABEL).length, 'every option sizes the chip');
  assert.deepEqual([...chip.matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1]), ['Priority'], 'only the chosen one shows');
  assert.match(chip, /<span class="ghost" aria-hidden="true">Issue type<\/span>/);
  assert.match(WATCH_CSS, /\.sortlbl > span \{ grid-area: 1 \/ 1;/);
  assert.match(WATCH_CSS, /\.sortlbl > \.ghost \{ visibility: hidden; \}/);
});

test('A Jira ticket\'s header offers Edit once its detail is read; a draft has none', () => {
  assert.match(focus('BILL-14', demoQuestionDetail()), /<button[^>]*data-act="po-edit"[^>]*>[^<]*Edit</);
  assert.doesNotMatch(focus('BILL-14', undefined), /data-act="po-edit"/);
});

test('On a Jira ticket the open intent check is Edit What and Why (its Create page confirms them); a draft keeps its tab', async () => {
  const { checkAction, checkRest } = await import('./readinessView.js');
  const line = { id: 'intent', label: 'What and Why confirmed by you', state: 'open', detail: '' } as never;
  const v = { lines: [line], ready: false, research: 'idle' } as never;
  assert.match(checkAction(line, v, true, 'watching:SHOP-61'), /<button type="button" class="act primary" data-act="po-edit" data-id="watching:SHOP-61">Edit What and Why<\/button>/);
  assert.match(checkRest(line, v, true), /Confirm them there, then Update/);
  assert.match(checkAction(line, v, false), /data-act="po-tab" data-data="what">Read What and Why/);
});
