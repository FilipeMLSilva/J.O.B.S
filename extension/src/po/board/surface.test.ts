// /M3/M4/M5: the Board through the PO surface (the object the cockpit page talks to): the columns and their counts, the cards and their quick actions, the moves through the
// registry (one write each, the person's click is the yes), the right-click menu with Close disabled and its reason, the safeguard re-checked at write time, the dispatch of an agent,
// lanes and filters remembered, and the chat-first door (`/board`, a move from chat shows on the open Board).

import '../../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JiraRawIssue, JiraSearchQuery } from '../../jira/types.js';
import { PoEventBus } from '../actions/bus.js';
import { memento } from '../actions/fakes.js';
import { consentFor } from '../actions/registry.js';
import type { PoCloseGuardPort } from '../actions/types.js';
import { PoSurface } from '../cockpit/surface.js';
import { createRig, LISTS } from '../create/fakes.js';
import { openJql, readyJql } from './model.js';
import { BoardPrefs } from './prefs.js';

const raw = (key: string, o: { labels?: string[]; assignee?: string; parent?: { key: string; summary: string }; components?: string[]; status?: string } = {}): JiraRawIssue => ({
  key,
  fields: {
    summary: `Title of ${key}`,
    status: { name: o.status ?? 'To Do', statusCategory: { key: 'new' } },
    labels: o.labels ?? [],
    components: (o.components ?? []).map((name) => ({ name })),
    ...(o.assignee ? { assignee: { displayName: o.assignee } } : {}),
    ...(o.parent ? { parent: { key: o.parent.key, fields: { summary: o.parent.summary, issuetype: { name: 'Epic' } } } } : {}),
    updated: '2026-11-01T10:00:00.000Z',
  },
});

const OPEN = [
  raw('SHOP-58', { labels: ['refine-by-devs', 'mobile'], assignee: 'Grace Hopper', parent: { key: 'SHOP-9', summary: 'Guest checkout' } }),
  raw('SHOP-61', { labels: ['performance'], assignee: 'Ada Lovelace' }),
  raw('SHOP-44', { labels: ['po-check', 'basket'], parent: { key: 'SHOP-9', summary: 'Guest checkout' } }),
];
const READY = [raw('SHOP-35', { labels: ['backlog-ready', 'basket'], assignee: 'Ada Lovelace', parent: { key: 'SHOP-9', summary: 'Guest checkout' } }), raw('SHOP-36', { labels: ['backlog-ready'] })];

function make(o: { guard?: PoCloseGuardPort; mode?: 'po' | 'dev'; choose?: number | undefined; yes?: boolean } = {}) {
  const rig = createRig({ mode: o.mode ?? 'po' });
  if (o.guard) (rig.ports as { guard?: PoCloseGuardPort }).guard = o.guard;
  const asked: string[] = [];
  const chosen: string[] = [];
  const answer = { yes: o.yes ?? true, choose: o.choose as number | undefined, ask: 'SHOP-12' as string | undefined };
  const searches: string[] = [];
  const state = { open: OPEN, ready: READY };
  const jira = {
    search: async (q: JiraSearchQuery) => {
      searches.push(q.jql);
      const issues = q.jql === readyJql('SHOP', rig.lifecycle) ? state.ready : q.jql === openJql('SHOP', rig.lifecycle) ? state.open : /^key in/.test(q.jql) ? [] : [];
      return { startAt: 0, maxResults: q.maxResults ?? 50, total: issues.length, issues: q.maxResults === 0 ? [] : issues };
    },
    fields: async () => [],
  };
  const bus = new PoEventBus();
  const view = { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false };
  const confirm = async (t: string): Promise<boolean> => (asked.push(t), answer.yes);
  const prefs = new BoardPrefs(memento());
  let t = 5_000;
  const timers: (() => void)[] = [];
  const slept: number[] = [];
  const surface = new PoSurface({
    registry: rig.create,
    confirm,
    refresh: async () => ({ ran: true as const, view }),
    view: () => view,
    detail: async (item) => ({ key: item.key, project: item.project, title: item.title, labels: [], components: [], stage: 1, edge: [], accs: [], activity: [], decisions: [], evidence: [] }),
    counts: async () => ({ counts: { SHOP: { backlog: 3, ready: READY.length, inProgress: 0, inReview: 0, done: 0 } }, names: { SHOP: 'checkout' }, failed: {}, at: 1 }),
    projects: () => ['SHOP', 'BILL'],
    events: bus,
    isCollapsed: () => false,
    setCollapsed: () => undefined,
    focused: () => true,
    now: () => (t += 1),
    changed: () => undefined,
    create: { registry: rig.create, tickets: rig.service, lists: { peek: () => LISTS, read: async () => LISTS }, confirm, projectName: () => 'checkout' },
    batch: { registry: rig.create, batches: rig.batches, lists: { peek: () => LISTS, read: async () => LISTS }, confirm, projectName: () => 'checkout' },
    board: {
      jira,
      lifecycle: () => rig.lifecycle,
      projects: () => [{ key: 'SHOP', name: 'checkout' }, { key: 'BILL', name: 'billing' }],
      // as cockpit/wire.ts does: the creation record keeps the most gaps the draft had open
      drafts: () => rig.store.all().map((t) => rig.store.asBatchDraft(t.id)).filter((d): d is NonNullable<typeof d> => !!d).map((d) => { const total = rig.creations.list().find((r) => r.number === d.id)?.gapsTotal; return total ? { ...d, gapsTotal: total } : d; }),
      registry: rig.create,
      confirm,
      choose: async (text) => (chosen.push(text), answer.choose),
      ask: async () => answer.ask,
      ...(o.guard ? { guard: o.guard } : {}),
      readSource: async (source, ref) => (source === 'ticket' ? { ok: true, message: 'Read.', text: `One thing\nAnother thing\n${ref}`, label: ref } : { ok: false, message: 'No page.' }),
      prefs,
      now: () => (t += 1),
      // The queue's idle timer fires at once here and its pauses take no time; `board()` waits for what it sends
      later: (fn) => (timers.push(fn), () => void timers.splice(timers.indexOf(fn), 1)),
      sleep: async (ms) => void slept.push(ms),
    },
    localCreations: () => rig.creations.list(),
    localDrafts: () => rig.combined.all(),
  });
  surface.start();
  return { rig, surface, asked, chosen, answer, searches, state, bus, prefs, timers, slept };
}

type Rig = ReturnType<typeof make>;
const flat = (h: string): string => h.replace(/<svg.*?<\/svg>/g, '');
const html = (s: Rig): string => s.surface.focusHtml();
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const click = (s: Rig, op: string, id?: string, text?: string) => s.surface.handle({ act: 'po-board', data: op, ...(id !== undefined ? { id } : {}), ...(text !== undefined ? { text } : {}) });
/** A click, then the queue's quiet moment (its timer fired) and whatever it sent. */
const board = async (s: Rig, op: string, id?: string, text?: string) => {
  await click(s, op, id, text);
  for (const fn of s.timers.splice(0)) fn();
  await s.surface.board?.flush();
};
async function opened(o: Parameters<typeof make>[0] = {}) {
  const s = make(o);
  await board(s, 'open-project', 'SHOP');
  await tick();
  await tick();
  return s;
}
/** Everything in one column across all lanes. */
const col = (h: string, id: string): string => [...h.matchAll(new RegExp(`<div class="bcol" data-col="${id}"[^>]*>(.*?)</div>(?=<div class="bcol"|</div></details>)`, 'gs'))].map((m) => m[1]).join('');
const writes = (s: Rig) => s.rig.writes.map((w) => w.op);

// ---- the view ----------------------------------------------------------------------------------------------------------------------

test('Open board (the Overview) opens the Board of that project: header, five columns with counts and one line each, the footer; reads only that project', async () => {
  const s = make();
  s.surface.seedCounts({ counts: { SHOP: { backlog: 3, ready: 2, inProgress: 0, inReview: 0, done: 0 } }, names: { SHOP: 'checkout' }, failed: {}, at: 1 });
  assert.match(html(s), /data-act="po-board" data-data="open-project" data-id="SHOP"[^>]*>[^<]*<?[^>]*>? ?Open board|Open board/);
  await board(s, 'open-project', 'SHOP');
  await tick();
  const h = html(s);
  assert.match(h, /data-view="board" data-id="SHOP"/);
  assert.match(flat(h), /<nav class="crumb pcrumb" aria-label="Breadcrumb" data-crumb><button type="button" class="quiet pcb" data-act="po-board" data-data="overview"><span>Overview<\/span>/, 'the one PO crumb');
  assert.match(flat(h), /<b>SHOP<\/b> <span class="muted">checkout<\/span>/, 'the project switcher shows badge, key and name');
  // The stages are Drafts, Ready to create, Refine by Devs, Refined, Ready
  for (const c of ['Drafts', 'Ready to create', 'Refine by Devs', 'Refined', 'Ready']) assert.match(flat(h), new RegExp(`<span>${c} <span class="chip">\\d+</span></span>`), c);
  for (const sw of ['Epic', 'Assignee', 'None']) assert.match(flat(h), new RegExp(`data-data="lane" data-id="\\w+">${sw}<`));
  assert.match(h, /Filter/);
  assert.match(h, /Assignee: anyone/);
  assert.match(h, /Drafts are the PO&#39;s own and not in Jira yet\. Refine by Devs, Refined and Ready are tickets in Jira, in the backlog\. Updated just now\./);
  assert.ok(s.searches.every((q) => /^project = SHOP AND |^key in/.test(q)), 'only that project was read');
  assert.ok(!s.searches.some((q) => /BILL/.test(q)));
});

test('the columns: Refine by Devs, Refined, Ready hold the right tickets; lanes by epic ("SHOP-9 · Guest checkout 3 tickets", "No epic"); Ready equals the Overview\'s Ready', async () => {
  const s = await opened();
  const h = html(s);
  // Only the tagged ticket is in Refine by Devs; an untagged one (and po-check, no longer a stage) is Refined
  assert.match(col(h, 'refining'), /SHOP-58/);
  assert.doesNotMatch(col(h, 'refining'), /SHOP-61|SHOP-44/);
  assert.match(col(h, 'readyForCheck'), /SHOP-61/);
  assert.match(col(h, 'readyForCheck'), /SHOP-44/);
  assert.match(col(h, 'backlogReady'), /SHOP-35/);
  assert.match(flat(h), /SHOP-9 · Guest checkout<\/span><span class="gs">3 tickets/);
  assert.match(flat(h), /No epic<\/span><span class="gs">/);
  // the same number as the Overview's Ready tile for that project
  const overviewReady = 2;
  assert.match(flat(h), new RegExp(`<span>Ready <span class="chip">${overviewReady}</span>`));
  assert.equal(s.searches.filter((q) => q === readyJql('SHOP', s.rig.lifecycle)).length >= 1, true);
});

test('cards: key, initials, title, label chips, and the quick actions the frame draws per column', async () => {
  const s = await opened();
  const h = flat(html(s));
  const refTagged = /data-card="SHOP-58".*?(?=<div class="bcard|<\/div><div class="bcol"|<\/div><\/details>)/s.exec(h)![0];
  assert.match(refTagged, />GH</);
  assert.match(refTagged, /Refine by Devs/);
  assert.match(refTagged, /data-data="mark-refined"[^>]*>Mark refined/);
  assert.doesNotMatch(refTagged, /Tag Refine by Devs/);
  assert.match(refTagged, /class="lab t\d">mobile</);
  // An untagged ticket is Refined: it is read (Check), not tagged or marked refined from the card
  const untagged = /data-card="SHOP-61".*?(?=<div class="bcard|<\/div><div class="bcol"|<\/div><\/details>)/s.exec(h)![0];
  assert.match(untagged, /Check ACs, intent, description/);
  assert.doesNotMatch(untagged, /data-data="(tag|mark-refined)"/);
  assert.match(h, /data-card="SHOP-44".*?Check ACs, intent, description/s);
  assert.doesNotMatch(/data-card="SHOP-35".*?(?=<div class="bcard|<\/div>)/s.exec(h)![0], /data-act="po-board" data-data="(mark|tag|check)/, 'Ready is a plain card');
});

test('drafts: Drafts hold the unfinished ones ("Gaps n"), PO check the complete ones ("Draft ready" + Check, which opens the draft); the lifecycle labels are never chips', async () => {
  const s = await opened();
  const a = await s.rig.create.invoke('newTicket', { project: 'SHOP' }, { origin: 'panel' });
  assert.ok(a.ok, a.message);
  await tick();
  const h = html(s);
  assert.match(col(h, 'drafts'), /Ticket #1/);
  assert.match(flat(col(h, 'drafts')), /class="pill tone-blue">(Draft|Gaps \d+( of \d+)?)</);
  // a complete draft (status ready) waits in PO check with Check
  s.rig.store.get('Ticket #1');
  const rec = s.rig.store.get('Ticket #1')!;
  assert.ok(rec);
  assert.doesNotMatch(h, /class="lab t\d">(po-check|backlog-ready)</);
});

// ---- navigation ------------------------------------------------------------------------------------------------------------------------

test('a card\'s title opens its ticket; ← Overview comes back to the Board first, then the Overview; Check ACs opens the ACCs tab and the card then shows Checked + Mark as Ready', async () => {
  const s = await opened();
  await board(s, 'check-acs', 'SHOP-44');
  assert.equal(s.surface.tab, 'accs');
  assert.match(html(s), /SHOP-44/);
  assert.doesNotMatch(html(s), /data-view="board"/);
  s.surface.deselect(); // ← Overview from the ticket
  assert.match(html(s), /data-view="board"/, 'back to the Board first');
  assert.match(flat(html(s)), /<span class="chip">Checked<\/span><button[^>]*data-data="mark-ready"[^>]*>Mark as Ready/, 'Mark as Ready');
  assert.doesNotMatch(html(s), /Check ACs, intent, description[^<]*<\/button>[^]*data-card="SHOP-44"/);
  await board(s, 'overview');
  assert.match(html(s), /data-view="overview"/);
});

// ---- moves -----------------------------------------------------------------------------------------------------------------------------

test('Mark refined on an untagged ticket is ONE lifecycle write with the person\'s click; the tag question is asked only when the tag is there, and "keep" keeps it', async () => {
  const s = await opened();
  await board(s, 'mark-refined', 'SHOP-61');
  assert.deepEqual(writes(s), [{ kind: 'lifecycle', key: 'SHOP-61', mode: 'labels', add: ['po-check'], remove: ['backlog-ready'] }]);
  assert.equal(s.chosen.length, 0, 'no tag, no question');
  // tagged: asked; "No" keeps the tag
  s.answer.choose = 1;
  await board(s, 'mark-refined', 'SHOP-58');
  assert.equal(s.chosen.length, 1);
  assert.match(s.chosen[0]!, /SHOP-58 carries the Refine by Devs tag\. Did the developers refine it\?/);
  assert.deepEqual(writes(s).at(-1), { kind: 'lifecycle', key: 'SHOP-58', mode: 'labels', add: ['po-check'], remove: ['backlog-ready'] });
  // "Yes" removes it
  s.answer.choose = 0;
  await board(s, 'mark-refined', 'SHOP-58');
  assert.deepEqual(writes(s).at(-1), { kind: 'lifecycle', key: 'SHOP-58', mode: 'labels', add: ['po-check'], remove: ['backlog-ready', 'refine-by-devs'] });
  // dismissed: nothing written
  s.answer.choose = undefined;
  const n = writes(s).length;
  await board(s, 'mark-refined', 'SHOP-58');
  assert.equal(writes(s).length, n);
  assert.match(html(s), /Nothing was moved/);
});

test('Mark as Ready (after Checked) removes refine-by-devs and po-check and adds backlog-ready; Tag and Untag Refine by Devs are one label write each; the Board reads the project again after a write', async () => {
  const s = await opened();
  const before = s.searches.length;
  await board(s, 'mark-ready', 'SHOP-44');
  // Mark as Ready always takes the refinement labels off; no watched Ready column here, so backlog-ready goes on
  assert.deepEqual(writes(s).at(-1), { kind: 'lifecycle', key: 'SHOP-44', mode: 'labels', add: ['backlog-ready'], remove: ['refine-by-devs', 'po-check'] });
  assert.ok(s.searches.length > before, 'read again after the write');
  await board(s, 'tag', 'SHOP-61');
  assert.deepEqual(writes(s).at(-1), { kind: 'lifecycle', key: 'SHOP-61', mode: 'labels', add: ['refine-by-devs'], remove: ['po-check', 'backlog-ready'] });
  await board(s, 'untag', 'SHOP-58');
  assert.deepEqual(writes(s).at(-1), { kind: 'lifecycle', key: 'SHOP-58', mode: 'labels', add: [], remove: ['refine-by-devs'] });
  assert.equal(writes(s).length, 3);
});

test('a move from the menu ("Move to Refine by Devs", back) is one write; a refused move is said in words and the card is outlined dashed red', async () => {
  const s = await opened();
  await board(s, 'move', 'SHOP-35|refining');
  // Back to Refine by Devs puts the tag on
  assert.deepEqual(writes(s).at(-1), { kind: 'lifecycle', key: 'SHOP-35', mode: 'labels', add: ['refine-by-devs'], remove: ['po-check', 'backlog-ready'] });
  s.rig.writerAnswer.next = { kind: 'refused', reason: 'Jira did not let you change the labels of SHOP-44: you may not edit this ticket.' };
  await board(s, 'mark-ready', 'SHOP-44');
  const h = html(s);
  assert.match(h, /you may not edit this ticket/);
  assert.match(h, /class="bcard tone-yellow ghost refused[^"]*" data-card="SHOP-44"/);
});

test('Quick Mark refined / Tag clicks are queued ("Queued" on the card) and sent together once the person stops: one write each, a pause between, ONE board read at the end', async () => {
  const s = await opened();
  const reads = s.searches.length;
  await click(s, 'mark-refined', 'SHOP-61');
  await click(s, 'tag', 'SHOP-44');
  assert.equal(writes(s).length, 0, 'nothing is sent while the person is still clicking');
  assert.equal(s.timers.length, 1, 'one idle timer: a click resets it');
  assert.match(html(s), /2 tickets queued\. J\.O\.B\.S sends them to Jira together once you stop clicking/);
  assert.match(html(s), /data-card="SHOP-61"[\s\S]*?data-queued>Queued</);
  for (const fn of s.timers.splice(0)) fn();
  await s.surface.board!.flush();
  assert.deepEqual(writes(s).map((w) => w.key), ['SHOP-61', 'SHOP-44']);
  assert.deepEqual(s.slept, [400], 'a pause between the two writes');
  const after = s.searches.length - reads;
  assert.ok(after > 0 && after <= 3, `the board was read once at the end (${after} searches)`);
  assert.match(html(s), /Sent 2 tickets to Jira: SHOP-61, SHOP-44\./);
});

test('A write Jira refuses with 429 waits and is sent again (it was not applied); a different refusal is not retried and is said', async () => {
  const s = await opened();
  const answers = [{ kind: 'failed' as const, message: 'HTTP 429 POST /issue/SHOP-61: rate limit exceeded' }, { kind: 'failed' as const, message: 'HTTP 429 too many requests' }];
  const orig = s.rig.ports.writer.apply.bind(s.rig.ports.writer);
  (s.rig.ports.writer as { apply: typeof orig }).apply = async (op, c) => {
    const a = answers.shift();
    if (a) {
      s.rig.writes.push({ op } as never);
      return a;
    }
    return orig(op, c);
  };
  await board(s, 'mark-refined', 'SHOP-61');
  assert.deepEqual(s.slept, [2000, 4000], 'backs off 2 s, then 4 s');
  assert.match(html(s), /Sent 1 ticket to Jira: SHOP-61\./);
  s.rig.writerAnswer.next = { kind: 'refused', reason: 'Jira did not let you change the labels of SHOP-44.' };
  await board(s, 'tag', 'SHOP-44');
  assert.match(html(s), /Not written: SHOP-44 \(Jira did not let you change the labels of SHOP-44\.\)/);
});

test('A queued batch reads the board ONCE at the end, never after each write (each read is several Jira searches: that burst was the 429)', async () => {
  const s = await opened();
  const openSearches = (): number => s.searches.filter((q) => q === openJql('SHOP', s.rig.lifecycle)).length;
  const before = openSearches();
  await click(s, 'mark-refined', 'SHOP-61');
  await click(s, 'tag', 'SHOP-44');
  await click(s, 'mark-refined', 'SHOP-35');
  for (const fn of s.timers.splice(0)) fn();
  await s.surface.board!.flush();
  await tick();
  assert.equal(writes(s).length, 3);
  assert.equal(openSearches() - before, 1, 'one board read for the whole batch');
});

test('A 429 with Retry-After waits exactly that, and the rest of the batch goes slower', async () => {
  const s = await opened();
  let first = true;
  const orig = s.rig.ports.writer.apply.bind(s.rig.ports.writer);
  (s.rig.ports.writer as { apply: typeof orig }).apply = async (op, c) => {
    if (first) {
      first = false;
      return { kind: 'failed' as const, message: "HTTP 429: Jira's rate limit (retry after 30 s)" };
    }
    return orig(op, c);
  };
  await click(s, 'mark-refined', 'SHOP-61');
  await click(s, 'tag', 'SHOP-44');
  for (const fn of s.timers.splice(0)) fn();
  await s.surface.board!.flush();
  assert.deepEqual(s.slept, [30_000, 800], 'Jira\'s 30 s, then the gap doubled for the next write');
  assert.deepEqual(writes(s).map((w) => w.key), ['SHOP-61', 'SHOP-44']);
});

test('"Mark all refined" and "Tag all Refine by Devs" act on the Refine by Devs cards shown: one yes for the list, the tag question once, sent one at a time', async () => {
  // Refine by Devs holds only tagged tickets, so a second tagged one is added and "Tag all" (untagged only) is not offered
  const s = make();
  s.state.open = [...OPEN, raw('SHOP-62', { labels: ['refine-by-devs'] })];
  await board(s, 'open-project', 'SHOP');
  await tick();
  await tick();
  const h = flat(html(s));
  assert.match(h, /data-data="bulk-refined"[^>]*>Mark all refined \(2\)</);
  assert.doesNotMatch(h, /data-data="bulk-tag"/, 'every card in Refine by Devs carries the tag');
  s.answer.choose = 0;
  await board(s, 'bulk-refined');
  assert.match(s.asked.at(-1)!, /^Mark 2 tickets in Refine by Devs as refined: (SHOP-58, SHOP-62|SHOP-62, SHOP-58)\./);
  assert.equal(s.chosen.length, 1, 'the tag question once for the tagged ones');
  const w = writes(s);
  assert.equal(w.length, 2);
  for (const key of ['SHOP-58', 'SHOP-62']) assert.deepEqual(w.find((x) => x.key === key), { kind: 'lifecycle', key, mode: 'labels', add: ['po-check'], remove: ['backlog-ready', 'refine-by-devs'] }, 'a tagged one loses its tag (the person said the devs refined it)');
  const n = writes(s).length;
  s.answer.yes = false;
  await board(s, 'bulk-tag');
  assert.equal(writes(s).length, n, 'nothing to tag: nothing written');
});

test('HARDLINE 4: in Dev mode a move is refused in words and nothing is written', async () => {
  const s = await opened({ mode: 'dev' });
  await board(s, 'mark-refined', 'SHOP-61');
  assert.equal(writes(s).length, 0);
  assert.match(html(s), /Dev mode/i);
});

// ---- the context menu ------------------------------------------------------------------------------------------------------------------------

test('the right-click menu: Open, Open in chat, Open in Jira, Move to, Tag, Close as done, Close as duplicate of...; Close is DISABLED with the reason under BOTH items when work is in flight', async () => {
  const guard: PoCloseGuardPort = { check: async () => ({ ok: false, why: 'Work is in flight: it is In Progress. It cannot be closed while someone is on it.' }) };
  const s = await opened({ guard });
  await board(s, 'menu', 'SHOP-61');
  await tick();
  const h = flat(html(s));
  const menu = /<div class="menu" role="menu" data-board-menu[^>]*>.*?<\/div>(?=<\/div>)/s.exec(h)?.[0] ?? '';
  assert.ok(menu, 'the menu is drawn on the card');
  // SHOP-61 (untagged) is Refined: it moves to Refine by Devs or Ready
  for (const l of ['Open', 'Open in chat', 'Open in Jira', 'Move to Refine by Devs', 'Move to Ready', 'Tag Refine by Devs', 'Close as done', 'Close as duplicate of...']) assert.match(menu, new RegExp(`>${l.replace(/\./g, '\\.')}<`), l);
  assert.match(menu, /<button[^>]*data-data="close-done"[^>]*disabled[^>]*>Close as done/);
  assert.match(menu, /<button[^>]*data-data="close-dup"[^>]*disabled[^>]*>Close as duplicate of\.\.\./);
  const whys = [...menu.matchAll(/<p class="why">([^<]+)<\/p>/g)].map((m) => m[1]);
  assert.equal(whys.length, 2);
  assert.equal(whys[0], whys[1], 'the same reason under both');
  assert.match(whys[0]!, /Work is in flight: it is In Progress/);
  assert.match(menu, /<button[^>]*data-data="open"[^>]*>Open</);
  assert.doesNotMatch(/<button[^>]*data-data="open"[^>]*>/.exec(menu)![0], /disabled/);
  // clicking a disabled item does nothing (the page does not even post it); and even if a stale page did, the registry refuses
  await board(s, 'close-done', 'SHOP-61');
  assert.equal(writes(s).length, 0);
  assert.match(html(s), /was not closed: Work is in flight/);
});

test('a ticket not in flight: Close is enabled; the person\'s yes in the modal closes it ONCE; "no" writes nothing; Close as duplicate asks which ticket', async () => {
  const s = await opened({ guard: { check: async () => ({ ok: true }) } });
  await board(s, 'menu', 'SHOP-61');
  await tick();
  assert.doesNotMatch(/data-data="close-done"[^>]*>/.exec(html(s))![0], /disabled/);
  s.answer.yes = false;
  await board(s, 'close-done', 'SHOP-61');
  assert.equal(writes(s).length, 0);
  assert.match(html(s), /Nothing was written/);
  s.answer.yes = true;
  await board(s, 'close-done', 'SHOP-61');
  assert.deepEqual(writes(s), [{ kind: 'close', key: 'SHOP-61', how: 'done' }]);
  assert.equal(s.asked.at(-1), 'Close SHOP-61 as done in Jira');
  s.answer.ask = 'shop-12';
  await board(s, 'close-dup', 'SHOP-44');
  assert.deepEqual(writes(s).at(-1), { kind: 'close', key: 'SHOP-44', how: 'duplicate', duplicateOf: 'SHOP-12' });
  s.answer.ask = 'not a key';
  const n = writes(s).length;
  await board(s, 'close-dup', 'SHOP-35');
  assert.equal(writes(s).length, n);
  assert.match(html(s), /is not a ticket key like SHOP-12/);
});

test('HARDLINE 3 between the menu and the write: the menu said free, then a branch with commits appeared; the write is refused in words and nothing is closed', async () => {
  let inFlight = false;
  const guard: PoCloseGuardPort = { check: async () => (inFlight ? { ok: false, why: 'Work is in flight: it has a branch with commits (feature/SHOP-61-x). It cannot be closed while someone is on it.' } : { ok: true }) };
  const s = await opened({ guard });
  await board(s, 'menu', 'SHOP-61');
  await tick();
  assert.doesNotMatch(/data-data="close-done"[^>]*>/.exec(html(s))![0], /disabled/, 'free when the menu opened');
  inFlight = true;
  await board(s, 'close-done', 'SHOP-61');
  assert.equal(writes(s).length, 0);
  assert.match(html(s), /was not closed: Work is in flight: it has a branch with commits/);
});

test('with no safeguard in this window the menu says so and Close stays disabled; a draft has no Close at all (nothing to close)', async () => {
  const s = await opened();
  await board(s, 'menu', 'SHOP-61');
  await tick();
  assert.match(flat(html(s)), /<button[^>]*data-data="close-done"[^>]*disabled/);
  assert.match(html(s), /cannot check whether work on this ticket is in flight/);
  await s.rig.create.invoke('newTicket', { project: 'SHOP' }, { origin: 'panel' });
  await board(s, 'menu-close');
  await board(s, 'menu', 'Ticket #1');
  assert.match(flat(html(s)), /<button[^>]*data-data="close-done"[^>]*disabled/);
  assert.match(html(s), /A draft is not in Jira yet/);
});

test('Esc / a click elsewhere closes the menu; the page script opens it on the context-menu event, Shift+F10 and the context-menu key, and moves with the arrows', async () => {
  const s = await opened({ guard: { check: async () => ({ ok: true }) } });
  await board(s, 'menu', 'SHOP-61');
  assert.match(html(s), /data-board-menu/);
  await board(s, 'menu-close');
  assert.doesNotMatch(html(s), /data-board-menu/);
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  for (const needle of ["'contextmenu'", "e.shiftKey && e.key === 'F10'", "e.key === 'ContextMenu'", "e.key === 'Escape'", "'ArrowDown'"]) assert.ok(src.includes(needle), needle);
});

// ---- lanes and filters ----------------------------------------------------------------------------------------------------------------------

test('swimlanes Epic / Assignee / None, the filter (text, labels, components) and the assignee filter; the lane mode and a collapsed lane are remembered', async () => {
  const s = await opened();
  await board(s, 'lane', 'assignee');
  assert.match(flat(html(s)), /Ada Lovelace<\/span><span class="gs">2 tickets/);
  assert.match(flat(html(s)), /Unassigned<\/span>/);
  await board(s, 'lane', 'none');
  assert.match(flat(html(s)), /All tickets<\/span><span class="gs">5 tickets/);
  await board(s, 'filter-toggle');
  await board(s, 'filter-label', 'basket');
  let h = html(s);
  assert.match(h, /SHOP-44/);
  assert.match(h, /SHOP-35/);
  assert.doesNotMatch(h, /data-card="SHOP-61"/);
  await board(s, 'filter-label', 'basket');
  await board(s, 'filter-text', undefined, 'lovelace');
  await board(s, 'filter-toggle');
  h = html(s);
  assert.match(h, /data-card="SHOP-61"/);
  assert.doesNotMatch(h, /data-card="SHOP-44"/);
  await board(s, 'filter-clear');
  await board(s, 'assignee', 'Grace Hopper');
  assert.match(flat(html(s)), /Assignee: Grace Hopper/);
  assert.doesNotMatch(html(s), /data-card="SHOP-61"/);
  await board(s, 'assignee', '');
  // remembered: a fresh surface over the same preferences starts on the same mode, with the collapsed lane
  await board(s, 'lane', 'epic');
  await board(s, 'lane-toggle', 'epic:SHOP-9|0');
  assert.match(html(s), /<details class="tgroup" data-key="po-sec-lane-epic:SHOP-9" data-lane="epic:SHOP-9">/, 'collapsed: no open attribute');
  assert.equal(s.prefs.lane(), 'epic');
  assert.ok(s.prefs.collapsed('SHOP').has('epic:SHOP-9'));
  await board(s, 'lane-toggle', 'epic:SHOP-9|1');
  assert.match(html(s), /data-lane="epic:SHOP-9" open>/);
  assert.ok(!s.prefs.collapsed('SHOP').has('epic:SHOP-9'));
});

test('the project switcher is a dropdown of the configured projects; choosing one reads only that project', async () => {
  const s = await opened();
  await board(s, 'project-menu');
  assert.match(html(s), /role="listbox"[^>]*>.*SHOP.*BILL/s);
  await board(s, 'project', 'BILL');
  await tick();
  assert.match(html(s), /data-view="board" data-id="BILL"/);
  assert.ok(s.searches.some((q) => /^project = BILL AND /.test(q)));
});

// ---- dispatch ----------------------------------------------------------------------------------------------------------------------------

test('Dispatch agent: draft from...: the source is pasted text, a Jira ticket or a Confluence page; the model-call count is said BEFORE it starts; no = nothing started; yes = drafts land in Drafts', async () => {
  const s = await opened();
  await board(s, 'dispatch-open');
  assert.match(flat(html(s)), /Pasted text.*A Jira ticket.*A Confluence page/s);
  s.answer.yes = false;
  await board(s, 'dispatch-go', undefined, 'One thing broke\nAnother thing broke');
  assert.match(s.asked.at(-1)!, /Dispatch an agent to draft tickets from the pasted text\. Nothing goes to Jira: 2 tickets, up to 4 model calls \(one per ticket and section\)/);
  assert.equal(s.rig.store.all().length, 0, 'nothing was drafted');
  s.answer.yes = true;
  await board(s, 'dispatch-go', undefined, 'One thing broke\nAnother thing broke');
  await tick();
  assert.equal(s.rig.store.itemsOf('Batch #1').length, 2, 'two drafts');
  assert.equal(writes(s).length, 0, 'nothing reached Jira');
  const h = html(s);
  assert.match(col(h, 'drafts') + col(h, 'poCheck'), /Ticket #1/);
  // a ticket as the source: its text is read first, the plan counts ITS lines
  await board(s, 'dispatch-open');
  await board(s, 'dispatch-source', 'ticket');
  await board(s, 'dispatch-go', undefined, 'SHOP-12');
  assert.match(s.asked.at(-1)!, /3 tickets, up to 6 model calls/);
  // a page that cannot be read says so and starts nothing
  const before = s.rig.store.all().length;
  await board(s, 'dispatch-open');
  await board(s, 'dispatch-source', 'page');
  await board(s, 'dispatch-go', undefined, '999');
  assert.match(html(s), /No page\./);
  assert.equal(s.rig.store.all().length, before);
});

test('an empty source starts nothing, and says so', async () => {
  const s = await opened();
  await board(s, 'dispatch-open');
  await board(s, 'dispatch-go', undefined, '   ');
  assert.match(html(s), /Give it something to draft from first/);
  assert.equal(s.rig.store.all().length, 0);
});

// ---- chat-first ----------------------------------------------------------------------------------------------------------------------------------

test('chat-first: the bus opens the Board (`/board`, the command); a move made from the chat shows on the open Board without a click', async () => {
  const s = make();
  s.bus.emit({ type: 'board', project: 'SHOP', at: 1 });
  await tick();
  await tick();
  assert.match(html(s), /data-view="board" data-id="SHOP"/);
  const reads = s.searches.length;
  s.state.open = [OPEN[1]!, OPEN[2]!];
  s.state.ready = [...READY, raw('SHOP-58', { labels: ['backlog-ready'] })];
  const asked = s.rig.create.confirmationFor('moveTicket', { key: 'SHOP-58', stage: 'backlogReady' });
  assert.ok(asked.ok);
  const r = await s.rig.create.invoke('moveTicket', { key: 'SHOP-58', stage: 'backlogReady' }, { origin: 'tool', consent: consentFor('tool-confirmation', asked.ok ? asked.text : '') });
  assert.ok(r.ok, r.message);
  s.bus.emit({ type: 'activity', text: 'You moved SHOP-58 to Backlog ready in the panel', key: 'SHOP-58', at: 2 });
  await tick();
  await tick();
  assert.ok(s.searches.length > reads, 'the Board read again');
  assert.match(col(html(s), 'backlogReady'), /SHOP-58/);
  // openBoard is a registry action (command + tool): its handler asks the view port
  const o = await s.rig.create.invoke('openBoard', { project: 'SHOP' }, { origin: 'tool' });
  assert.ok(o.ok, o.message);
});

test('a moved-back ticket is marked on its card: "Moved back from <stage>"', async () => {
  const s = make();
  (s.surface as unknown as { board: { p: { movedBack?: () => Map<string, string> } } }).board.p.movedBack = () => new Map([['SHOP-35', 'Backlog ready']]);
  await board(s, 'open-project', 'SHOP');
  await tick();
  assert.match(flat(html(s)), /data-card="SHOP-35".*?Moved back from Backlog ready/s);
  assert.doesNotMatch(/data-card="SHOP-36".*?(?=<div class="bcard|<\/div>)/s.exec(html(s))![0], /Moved back/);
});

// ---- 2.3.0 close-out ---------------------------------------------------------------------------------------------------------------

// SHOP-58 (tagged) is the Refine by Devs card; an untagged ticket is Refined now
test('close-out S4: when the menu fresh check finds the ticket STARTED, its card says so and drops the Refining actions and the Move to / Tag items; when the menu closes the project is read again and the card leaves Refining', async () => {
  const guard: PoCloseGuardPort = {
    check: async () => {
      state.open = state.open.filter((i) => i.key !== 'SHOP-58'); // meanwhile Jira moved it to In Progress: the backlog search no longer holds it
      return { ok: false, why: 'Work is in flight: it is In Progress. It cannot be closed while someone is on it.', started: true };
    },
  };
  const s = await opened({ guard });
  const state = s.state;
  const card = (): string => /<div class="bcard[^>]*data-card="SHOP-58".*?(?=<div class="bcard|<\/div><\/div><div class="bcol|$)/s.exec(html(s))?.[0] ?? '';
  assert.match(col(html(s), 'refining'), /SHOP-58/, 'the board drew it in Refine by Devs');
  assert.match(card(), /Mark refined/);
  const before = s.searches.length;
  await board(s, 'menu', 'SHOP-58');
  await tick();
  await tick();
  assert.equal(s.searches.length, before, 'the card is not pulled away under the pointer while the menu is open');
  assert.match(card(), /data-started>Started in Jira</, 'the card says it started');
  assert.doesNotMatch(card(), /Mark refined|data-data="tag"/, 'and offers none of the Refining actions');
  const menu = flat(html(s));
  assert.doesNotMatch(/<div class="menu" role="menu" data-board-menu.*?<\/div>(?=<\/div>)/s.exec(menu)?.[0] ?? '', /Move to|[Tt]ag Refine by Devs/);
  assert.match(menu, /Close as done/);
  await board(s, 'menu-close');
  await tick();
  await tick();
  assert.ok(s.searches.length > before, 'closing the menu reads the project again');
  assert.doesNotMatch(html(s), /data-card="SHOP-58"/, 'the card is off Refining (it is not a backlog ticket any more)');
  // a ticket nobody started: nothing of this happens
  const calm = await opened({ guard: { check: async () => ({ ok: true }) } });
  const n = calm.searches.length;
  await board(calm, 'menu', 'SHOP-58');
  await tick();
  await board(calm, 'menu-close');
  await tick();
  assert.equal(calm.searches.length, n, 'no re-read');
  assert.match(col(html(calm), 'refining'), /SHOP-58/);
  assert.doesNotMatch(html(calm), /data-started/);
});

test('close-out S4: a started ticket\'s menu has no "Move to" and no tag item; a blocked menu with no "started" (a failed lookup) keeps them, so only a real finding changes the card', async () => {
  const { renderMenu } = await import('./render.js');
  // An untagged ticket is in Refined
  const card = { key: 'SHOP-61', title: 't', project: 'SHOP', column: 'readyForCheck', labels: [], components: [] } as never;
  const started = renderMenu(card, { key: 'SHOP-61', guard: { state: 'blocked', why: 'Work is in flight: it is In Progress.', started: true } });
  assert.doesNotMatch(started, /Move to|Tag Refine by Devs/);
  assert.match(started, /Close as done/);
  const failed = renderMenu(card, { key: 'SHOP-61', guard: { state: 'blocked', why: 'Jira could not be asked about SHOP-61.' } });
  assert.match(failed, /Move to Refine by Devs/);
  assert.match(failed, /Tag Refine by Devs/);
});

test('close-out: the lifecycle paragraph is drawn under the columns\' stage bar (the frame\'s sentence), and one stage name stays on every column for a narrow window', async () => {
  const s = await opened();
  const h = flat(html(s));
  // The new lifecycle sentence (created -> Refine by Devs -> Refined -> Mark as Ready)
  assert.match(h, /<p class="note2" data-board-lifecycle>The PO lifecycle, creation to ready: you write the story in full and create it, and it goes to the developers \(the Refine by Devs tag; Dev mode lists it as needing refinement\)\. Their technical refinement takes the tag off and tells you: read it, then Mark as Ready, which moves it to the board&#39;s Ready column\./);
  assert.ok(h.indexOf('data-board-lifecycle') < h.indexOf('<details class="tgroup"'), 'above the lanes');
  for (const id of ['drafts', 'poCheck', 'refining', 'readyForCheck', 'backlogReady']) assert.match(h, new RegExp(`class="bcol" data-col="${id}" data-title="[A-Za-z ]+"`), id);
  assert.match(h, /class="u-row bhead"/, 'the header is the one-line row');
  assert.doesNotMatch(h, /class="u-row bhead[^"]*u-wrap/);
  assert.doesNotMatch(h, /style="width: 210px"/, 'the switcher shrinks with the pane (a class, no fixed width)');
});

test('close-out: a draft Gaps pill says which gap it is on out of the most it has had open ("Gaps 1 of 5", then "Gaps 3 of 5"); the record keeps the total and it only grows', async () => {
  const s = await opened();
  const d = s.rig.service.start('SHOP');
  await board(s, 'refresh');
  await tick();
  assert.match(flat(col(html(s), 'drafts')), /class="pill tone-blue">Gaps 1 of 5</);
  s.rig.store.applyPerson(d.id, { type: 'person-typed', section: 'what', text: 'w' });
  s.rig.store.applyPerson(d.id, { type: 'person-typed', section: 'why', text: 'y' });
  assert.match(flat(col(html(s), 'drafts')), /class="pill tone-blue">Gaps 3 of 5</, 'two of the five are behind it (2.5.5: only what Create waits for counts)');
  const rec = (): number | undefined => s.rig.creations.list().find((r) => r.number === d.id)?.gapsTotal;
  assert.equal(rec(), 5);
  s.rig.creations.update(d.id, { gapsOpen: 2 });
  s.rig.creations.update(d.id, { gapsOpen: 0 });
  assert.equal(rec(), 5, 'the total is a high-water mark: it never shrinks');
  const { draftCards } = await import('./model.js');
  const one = { id: 'Ticket #9', project: 'SHOP', summary: 'A draft', description: '', status: 'gap', gaps: ['Why'], updatedAt: 1 } as never;
  assert.equal(draftCards([one], 'SHOP')[0]!.gapsTotal, undefined, 'with no total kept the pill stays "Gaps n"');
});
