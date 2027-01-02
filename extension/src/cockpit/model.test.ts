// Item 3: the cockpit's view model. Pure: a queue built from invented data, a fixed clock.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue, type PrInput, type RunInput, type TicketInput } from '../queue/states.js';
import { FILTERS, freshnessOf, matchesFilter, mergeRefresh, MODE_LABEL, NARROW_PX, sidecarLabel, visibleQueue, type QueueView } from './model.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const DAY = 86_400_000;
const ME = 'alice-dev';

const pr = (n: number, over: Partial<PrInput> = {}): PrInput => ({ repo: 'ghe.example.test/acme/widget-api', number: n, title: `PR ${n}`, author: 'bob-dev', createdAt: new Date(NOW - DAY).toISOString(), draft: false, ci: 'passing', review: 'pending', merge: 'clean', ...over });
const tk = (key: string, over: Partial<TicketInput> = {}): TicketInput => ({ key, summary: `Ticket ${key}`, status: 'To Do', assignee: null, reporter: 'rita', created: new Date(NOW - DAY).toISOString(), recent: 'added', labels: ['refine-by-devs'], sprint: false, ...over });

function queue() {
  const runs: RunInput[] = [
    { id: 'adhoc-1', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #1' },
    { key: 'ABC-9', title: 'Running one', status: 'running', stage: 'Tests' },
    { id: 'r', repo: 'ghe.example.test/acme/widget-api', title: 'review', status: 'running', dispatch: { agent: 'review', number: 77 } },
    { key: 'ABC-8', title: 'refine', status: 'running', dispatch: { agent: 'refine' } },
  ];
  return buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    prs: [pr(1), pr(2, { author: ME, ci: 'failing' }), pr(3, { title: 'Hidden bot PR', author: 'dependabot[bot]' })],
    tickets: [tk('ABC-1'), tk('ABC-2', { status: 'In Progress', assignee: ME }), tk('ABC-3', { recent: 'updated', labels: [], status: 'To Do', assignee: 'bob' })],
    runs,
    decisions: [{ id: 'd1', key: 'ABC-5', text: 'Move to In Review?' }],
    ignore: { prs: ['author:dependabot[bot]'] },
  });
}

const view = (over: Partial<QueueView> = {}): QueueView => ({ filter: 'all', query: '', showIgnored: false, ...over });
const keysOf = (q: ReturnType<typeof visibleQueue>): string[] => q.sections.flatMap((s) => s.items.map((i) => i.key));

test('FILTERS lists the four tabs in order', () => {
  assert.deepEqual(FILTERS.map((f) => f.id), ['all', 'tickets', 'prs', 'backlog']);
  assert.equal(NARROW_PX, 760);
  assert.equal(MODE_LABEL.po, 'PO');
  assert.equal(sidecarLabel('up'), 'Sidecar up');
  assert.equal(sidecarLabel('down'), 'Sidecar down');
  assert.equal(sidecarLabel('unknown'), 'Sidecar unknown');
});

test('tab All shows every row that is not ignored; the sections come in order Needs you, Running, Watching, Backlog', () => {
  const v = visibleQueue(queue(), view());
  assert.deepEqual(v.sections.map((s) => s.group), ['needs-you', 'running', 'watching', 'backlog']);
  assert.deepEqual(v.sections.map((s) => s.label), ['Needs you', 'Running', 'Watching', 'Backlog']);
  assert.ok(!keysOf(v).includes('#3'), 'the ignored PR is hidden');
  assert.equal(v.ignored, 1);
  assert.equal(v.total, keysOf(v).length);
});

test('tab Tickets: tickets, runs, ad-hoc chats, Jira questions and agents on a ticket, but no PR and no agent on a PR', () => {
  const k = keysOf(visibleQueue(queue(), view({ filter: 'tickets' })));
  for (const want of ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-9', 'adhoc-1', 'ABC-8', 'ABC-5']) assert.ok(k.includes(want), `${want} in ${k.join(',')}`);
  assert.ok(!k.includes('#1') && !k.includes('#2') && !k.includes('#77'));
});

test('tab PRs: pull requests and an agent dispatched on a PR only', () => {
  const k = keysOf(visibleQueue(queue(), view({ filter: 'prs' })));
  assert.deepEqual([...k].sort(), ['#1', '#2', '#77']);
});

test('tab Backlog: only the grey group', () => {
  const v = visibleQueue(queue(), view({ filter: 'backlog' }));
  assert.ok(v.total > 0);
  for (const s of v.sections) {
    if (s.group !== 'backlog') assert.equal(s.items.length, 0, s.group);
    else assert.ok(s.items.length > 0);
  }
  const q = queue();
  assert.equal(matchesFilter(q.items.find((i) => i.key === 'ABC-3')!, 'backlog'), true);
  assert.equal(matchesFilter(q.items.find((i) => i.key === '#1')!, 'backlog'), false);
});

test('the ignored toggle shows the ignored rows (flagged), and the count on a section never counts them', () => {
  const q = queue();
  const off = visibleQueue(q, view());
  const on = visibleQueue(q, view({ showIgnored: true }));
  assert.equal(on.total, off.total + 1);
  const ignoredRow = on.sections.flatMap((s) => s.items).find((i) => i.key === '#3')!;
  assert.equal(ignoredRow.ignored, true);
  const sec = on.sections.find((s) => s.items.includes(ignoredRow))!;
  assert.equal(sec.count, sec.items.length - 1, 'the heading number leaves the ignored row out');
  assert.equal(on.ignored, 1, 'the toggle count stays');
});

test('the command box narrows the rows through the shared filter engine and says "N of M"', () => {
  const v = visibleQueue(queue(), view({ query: 'ABC-2' }));
  assert.deepEqual(keysOf(v), ['ABC-2']);
  assert.equal(v.count, `1 of ${visibleQueue(queue(), view()).total}`);
  assert.equal(v.queryError, undefined);
  const byTitle = visibleQueue(queue(), view({ query: 'Running one' }));
  assert.deepEqual(keysOf(byTitle), ['ABC-9']);
  const byChat = visibleQueue(queue(), view({ query: 'Ad-Hoc' }));
  assert.ok(keysOf(byChat).includes('adhoc-1'), 'the chat name is searchable');
});

test('a syntax error in the query is reported and leaves the rows alone; a leading ">" is a command, not a filter; blank is no filter', () => {
  const all = visibleQueue(queue(), view());
  const bad = visibleQueue(queue(), view({ query: '(((' }));
  assert.ok(bad.queryError, 'an error is named');
  assert.equal(bad.total, all.total);
  assert.equal(bad.count, undefined);
  const cmd = visibleQueue(queue(), view({ query: '>Open settings' }));
  assert.equal(cmd.total, all.total);
  assert.equal(cmd.queryError, undefined);
  assert.equal(cmd.count, undefined);
  const blank = visibleQueue(queue(), view({ query: '   ' }));
  assert.equal(blank.total, all.total);
  assert.equal(blank.count, undefined);
});

test('the tab and the query combine (the query narrows inside the tab)', () => {
  const v = visibleQueue(queue(), view({ filter: 'prs', query: 'PR 2' }));
  assert.deepEqual(keysOf(v), ['#2']);
  assert.equal(v.count, '1 of 3');
});

// ---- mergeRefresh --------------------------------------------------------------------------------------------------------------

test('mergeRefresh: nothing is idle; one source is itself; two take the OLDEST update', () => {
  assert.deepEqual(mergeRefresh(undefined, undefined), { busy: false });
  assert.deepEqual(mergeRefresh({ busy: false, lastUpdated: 100 }, undefined), { busy: false, lastUpdated: 100 });
  assert.equal(mergeRefresh({ busy: false, lastUpdated: 500 }, { busy: false, lastUpdated: 200 }).lastUpdated, 200);
});

test('mergeRefresh: a source with no update time means there is no merged time (the line then says stale)', () => {
  const m = mergeRefresh({ busy: false, lastUpdated: 500 }, { busy: false });
  assert.equal(m.lastUpdated, undefined);
});

test('mergeRefresh: busy when either is busy, failed when either failed, cache when either is from cache, waitUntil is the latest', () => {
  const m = mergeRefresh({ busy: true, lastUpdated: 1, waitUntil: 10 }, { busy: false, lastUpdated: 2, fromCache: true, failed: 'GitHub 502', waitUntil: 30 });
  assert.equal(m.busy, true);
  assert.equal(m.fromCache, true);
  assert.equal(m.failed, 'GitHub 502');
  assert.equal(m.waitUntil, 30);
  const none = mergeRefresh({ busy: false, lastUpdated: 1 }, { busy: false, lastUpdated: 2 });
  assert.equal(none.busy, false);
  assert.equal('fromCache' in none, false);
  assert.equal('failed' in none, false);
  assert.equal('waitUntil' in none, false);
});

test('freshnessOf is one line for two sources: fresh, stale, refreshing, failed', () => {
  const fresh = freshnessOf({ busy: false, lastUpdated: NOW - 120_000 }, { busy: false, lastUpdated: NOW - 60_000 }, NOW);
  assert.equal(fresh.text, 'Updated 2 min ago', 'the oldest');
  assert.equal(fresh.stale, false);
  assert.equal(freshnessOf({ busy: true, lastUpdated: NOW }, { busy: false, lastUpdated: NOW }, NOW).text, 'Refreshing');
  const cached = freshnessOf({ busy: false, lastUpdated: NOW, fromCache: true }, { busy: false, lastUpdated: NOW }, NOW);
  assert.equal(cached.text, 'Stale · Press to refresh');
  const failed = freshnessOf({ busy: false, lastUpdated: NOW, failed: 'nope' }, undefined, NOW);
  assert.equal(failed.tone, 'fail');
  assert.equal(freshnessOf(undefined, undefined, NOW).text, 'Stale · Press to refresh');
});

// ---- Stage M (M-2): the "Autonomous: n of 7" chip (seven; it was five) ----
import { autonomyCount, autonomousChip, AUTONOMY_SKIPS } from './model.js';
import { renderTopRight } from './render.js';

test('autonomyCount counts the eight switches that are on; the old master switch alone means the five pipeline questions', () => {
  const on = (...keys: string[]) => (k: string) => keys.includes(k);
  assert.deepEqual([...AUTONOMY_SKIPS], ['planning', 'validation', 'docs', 'commitPush', 'pr', 'reviews', 'decisions', 'openOnClick']);
  assert.equal(autonomyCount(on()), 0);
  assert.equal(autonomyCount(on('planning', 'pr')), 2);
  assert.equal(autonomyCount(on('planning', 'validation', 'docs', 'commitPush', 'pr')), 5);
  assert.equal(autonomyCount(on('planning', 'validation', 'docs', 'commitPush', 'pr', 'reviews', 'decisions', 'openOnClick')), 8);
  assert.equal(autonomyCount(on('decisions', 'openOnClick')), 2, 'the two choice switches count on their own');
  assert.equal(autonomyCount(on(), true), 5, 'legacy jobs.autonomous true, no skip set: the old single switch covered the five pipeline questions');
  assert.equal(autonomyCount(on('docs'), true), 1, 'an explicit skip wins over the legacy flag');
  assert.equal(autonomyCount(() => undefined), 0);
});

test('autonomousChip text: off, n of 8, on (all)', () => {
  assert.equal(autonomousChip(0).text, 'Autonomous off');
  assert.equal(autonomousChip(2).text, 'Autonomous 2 of 8');
  assert.equal(autonomousChip(5).text, 'Autonomous 5 of 8');
  assert.equal(autonomousChip(8).text, 'Autonomous on');
  assert.equal(autonomousChip(8).on, true);
  assert.equal(autonomousChip(5).on, false);
  assert.equal(autonomousChip(2).on, false);
});

test('the top bar chip draws the count and still carries data-act="autonomous"', () => {
  const base = { sidecar: 'up' as const, unread: 0, version: '2' };
  assert.match(renderTopRight({ ...base, autonomous: true, autonomousCount: 2 }), /data-act="autonomous"[^>]*>Autonomous 2 of 8</);
  assert.match(renderTopRight({ ...base, autonomous: false, autonomousCount: 0 }), />Autonomous off</);
  assert.match(renderTopRight({ ...base, autonomous: true, autonomousCount: 8 }), />Autonomous on</);
  assert.match(renderTopRight({ ...base, autonomous: false }), />Autonomous off</, 'no count given: the old boolean');
  assert.match(renderTopRight({ ...base, autonomous: true }), />Autonomous on</);
});

import { opensOnClick } from './model.js';

test('Caveat 3: a click opens the chat only when jobs.autonomous.skip.openOnClick is on and the kill switch is off', () => {
  assert.equal(opensOnClick(undefined, false), false, 'off by default: a click only shows the item');
  assert.equal(opensOnClick(false, false), false);
  assert.equal(opensOnClick('true', false), false, 'only exactly true');
  assert.equal(opensOnClick(true, false), true);
  assert.equal(opensOnClick(true, undefined), true);
  assert.equal(opensOnClick(true, true), false, 'never while stopped');
});

import { groupByTicket, visibleQueue as vq } from './model.js';
import { renderQueue } from './render.js';
import { buildFocus, newPrUrl, renderFocus } from './focus.js';
import { chatTargetOf } from './chatTarget.js';

const G_NOW = Date.parse('2026-10-22T12:00:00Z');
const gpr = (repo: string, number: number, title: string, over: Partial<PrInput> = {}): PrInput => ({ repo, number, title, author: 'bob-dev', createdAt: new Date(G_NOW - 86_400_000).toISOString(), draft: false, ci: 'passing', review: 'pending', merge: 'clean', ...over });
const gq = () =>
  buildQueue({
    now: G_NOW,
    me: { github: 'alice-dev' },
    prs: [
      gpr('h.example.test/acme/api', 1, '[ABC-1] api part'),
      gpr('h.example.test/acme/web', 2, '[ABC-1] web part', { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() }),
      gpr('h.example.test/acme/ios', 3, '[ABC-1] ios part'),
      gpr('h.example.test/acme/api', 4, '[ABC-2] alone'),
      gpr('h.example.test/acme/api', 5, 'no key at all'),
    ],
  });
const gkeys = { 'h.example.test/acme/api#1': 'ABC-1', 'h.example.test/acme/web#2': 'ABC-1', 'h.example.test/acme/ios#3': 'ABC-1', 'h.example.test/acme/api#4': 'ABC-2' };

test('A ticket with ONE pull request under its review is one row: the PR shows In review, the review is not a second row', () => {
  const prs = [gpr('h.example.test/acme/api', 1, '[ABC-1] - fix bulk actions', { review: 'approved', myActivityAt: new Date(G_NOW - 3 * 86_400_000).toISOString(), lastCommitAt: new Date(G_NOW - 86_400_000).toISOString() } as Partial<PrInput>)];
  const runs: RunInput[] = [{ key: 'ABC-1', title: 'ABC-1: h.example.test/acme/api#1', status: 'running', dispatch: { agent: 'review' } }];
  const items = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs, runs }).items, { 'h.example.test/acme/api#1': 'ABC-1' });
  assert.equal(items.length, 1, items.map((i) => `${i.kind}:${i.key}:${i.state}`).join(', '));
  assert.equal(items[0]!.kind, 'pr');
  assert.equal(items[0]!.state, 'In review');
  assert.equal(items[0]!.group, 'running');
  const done = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs, runs: [{ ...runs[0]!, status: 'done', dispatch: { agent: 'review', finished: true } }] }).items, { 'h.example.test/acme/api#1': 'ABC-1' });
  assert.deepEqual(done.map((i) => [i.kind, i.group]), [['pr', 'needs-you']], 'its verdict is ready: the PR row is Needs you, still one row');
});

test('Caveat 5: the PRs of one ticket (two or more) are one group row in the place of the most urgent; the rest stay #n rows', () => {
  const items = groupByTicket(gq().items, gkeys);
  const g = items.find((i) => i.kind === 'prgroup')!;
  assert.equal(g.id, 'group:ABC-1');
  assert.equal(g.key, 'ABC-1');
  assert.equal(g.children!.length, 3);
  assert.equal(g.group, 'needs-you', 'the group sits where its most urgent PR is');
  assert.equal(g.title, 'api part', 'the key is not repeated in the title');
  assert.equal(g.meta, '3 pull requests · 3 repos');
  assert.deepEqual(items.filter((i) => i.kind === 'pr').map((i) => i.key).sort(), ['#4', '#5'], 'a key of one PR, and no key, stay plain');
  assert.equal(groupByTicket(gq().items).some((i) => i.kind === 'prgroup'), false, 'no keys known: nothing is grouped');
});

test('Caveat 5: a ticket\'s group counts as one item of its section, a query that keeps one PR shows that PR alone, and the PRs tab keeps the group', () => {
  const all = vq(gq(), { filter: 'all', query: '', showIgnored: false, prKeys: gkeys });
  const plain = vq(gq(), { filter: 'all', query: '', showIgnored: false });
  assert.deepEqual(plain.sections.map((s) => s.count), [4, 0, 1, 0]);
  assert.deepEqual(all.sections.map((s) => s.count), [3, 0, 0, 0], 'the 3 PRs of ABC-1 are one ticket (in Needs you), #4 and #5 stay');
  const one = vq(gq(), { filter: 'all', query: 'ios', showIgnored: false, prKeys: gkeys });
  assert.deepEqual(one.sections.flatMap((s) => s.items).map((i) => i.kind), ['pr']);
  assert.ok(vq(gq(), { filter: 'prs', query: '', showIgnored: false, prKeys: gkeys }).sections.flatMap((s) => s.items).some((i) => i.kind === 'prgroup'));
});

test('Caveat 5: the group row is collapsed until opened; open, it lists each PR row with its own pill', () => {
  const base = { queue: gq(), filter: 'all' as const, query: '', showIgnored: false, top: { sidecar: 'up' as const, autonomous: false, unread: 0, version: 'x' }, now: G_NOW, prKeys: gkeys };
  const shut = renderQueue(base);
  assert.match(shut, /class="row prgroup [^"]*"[^>]*aria-expanded="false" data-act="select" data-id="group:ABC-1"/);
  assert.doesNotMatch(shut, /class="kids"/);
  const open = renderQueue({ ...base, expanded: ['group:ABC-1'] });
  assert.match(open, /aria-expanded="true"/);
  assert.equal((open.match(/class="kids"/g) ?? []).length, 1);
  for (const id of ['h.example.test/acme/api#1', 'h.example.test/acme/web#2', 'h.example.test/acme/ios#3']) assert.ok(open.includes(`data-id="${id}"`), id);
});

test('Caveat 5: a group shows its PRs, offers one review for all, and its chat is the ticket\'s review chat', () => {
  const g = groupByTicket(gq().items, gkeys).find((i) => i.kind === 'prgroup')!;
  const f = buildFocus({ item: g, now: G_NOW });
  assert.equal(f.tab, 'pr');
  assert.deepEqual(f.actions.map((a) => a.id), ['chat-open', 'group-open-urls']);
  assert.deepEqual(f.decision!.buttons.map((a) => a.id), ['group-review']);
  assert.equal(f.decision!.buttons[0]!.label, 'Review remaining 2', '#2 is already reviewed');
  assert.equal(f.decision!.text, '2 of 3 pull requests need a review.');
  const html = renderFocus(f);
  assert.equal((html.match(/data-act="group-review"/g) ?? []).length, 1);
  assert.match(html, /<section class="decision[^"]*">(?:(?!<\/section>)[\s\S])*data-act="group-review"/, 'in the card, not under the tabs');
  assert.equal(f.tabs!.pr.rows.length, 3);
  assert.match(renderFocus(f), /#1 api part|#1 \[ABC-1\] api part/);
  assert.deepEqual(chatTargetOf(g, {}), { role: 'review', key: 'ABC-1' });
});

// ---- 2026-10-22: a ticket's group says what its PRs are, and where it stands -------------------------------------------------------------

import { STATE_PRIORITY } from './model.js';
import { COCKPIT_CSS as COCKPIT_CSS_G, renderGroup } from './render.js';

const H = 'h.example.test/acme';
const six = (over: Partial<Record<number, Partial<PrInput>>> = {}) => {
  const reviewed = { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() };
  const again = { myActivityAt: new Date(G_NOW - 5000).toISOString(), lastCommitAt: new Date(G_NOW - 1000).toISOString() };
  const base: Record<number, Partial<PrInput>> = { 1: reviewed, 2: {}, 3: {}, 4: again, 5: again, 6: again };
  const prs = [1, 2, 3, 4, 5, 6].map((n) => gpr(`${H}/r${n}`, n, `[ABC-1] part ${n}`, { ...base[n], ...over[n] }));
  const keys = Object.fromEntries(prs.map((p) => [`${p.repo}#${p.number}`, 'ABC-1']));
  return { prs, keys };
};

test('A 6-repo review (1 reviewed, 2 need review, 3 re-review) is one row with the tags Needs review, Re-review, Reviewed, in that order', () => {
  const { prs, keys } = six();
  const g = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys)[0]!;
  assert.equal(g.kind, 'prgroup');
  assert.deepEqual(g.tags!.map((t) => [t.label, t.count]), [['Needs review', 2], ['Re-review', 3], ['Reviewed', 1]]);
  assert.equal(g.group, 'needs-you');
  assert.deepEqual(g.dots!.map((d) => d.tone), ['yellow', 'green'], 'one dot per colour: yellow (needs review, re-review) and green (reviewed)');
  assert.ok(STATE_PRIORITY.indexOf('needs-review') < STATE_PRIORITY.indexOf('re-review') && STATE_PRIORITY.indexOf('re-review') < STATE_PRIORITY.indexOf('reviewed'));
  const html = renderGroup(g, undefined, false);
  // the collapsed row draws no tags, only the three share dots; the states, in that order with their counts, are its tooltip.
  assert.doesNotMatch(html, /class="pill /);
  assert.match(html, /<span class="more3" role="img" aria-label="2 Needs review, 3 Re-review, 1 Reviewed" title="2 Needs review, 3 Re-review, 1 Reviewed">/);
  assert.equal((html.match(/<i class="dot tone-/g) ?? []).length, 2);
  assert.doesNotMatch(html, /▸|▾|class="chev"/, 'dots, not arrows');
});

test('The group is under Watching only when every PR is reviewed, and all green is one green dot', () => {
  const r = { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() };
  const { prs, keys } = six({ 2: r, 3: r, 4: r, 5: r, 6: r });
  const g = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys)[0]!;
  assert.equal(g.group, 'watching');
  assert.deepEqual(g.tags!.map((t) => t.label), ['Reviewed']);
  assert.deepEqual(g.dots!.map((d) => d.tone), ['green']);
});

test('While the ticket\'s review agent runs, the PRs it reviews are In review and the group is under Running; finished, Review ready', () => {
  const r = { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() };
  const { prs, keys } = six({ 1: r });
  const run = (finished: boolean) =>
    buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs, runs: [{ key: 'ABC-1', title: 'ABC-1: 5 pull requests', status: finished ? 'done' : 'running', dispatch: { agent: 'review', ...(finished ? { finished: true } : {}) } }] }).items;
  const items = run(false);
  const g = groupByTicket(items, keys).find((i) => i.kind === 'prgroup')!;
  assert.equal(g.group, 'running', 'all the reviews that are due are running');
  assert.deepEqual(g.tags!.map((t) => [t.label, t.count]), [['In review', 5], ['Reviewed', 1]]);
  assert.ok(g.children!.every((c) => c.kind === 'pr'), 'the review is the group itself, not a row inside it');
  assert.ok(g.reviewId, 'it remembers the review it took in');
  assert.equal(groupByTicket(items, keys).filter((i) => i.kind === 'agent').length, 0, 'not a second row next to it');
  const done = groupByTicket(run(true), keys).find((i) => i.kind === 'prgroup')!;
  assert.equal(done.group, 'needs-you');
  assert.equal(done.tags![0]!.label, 'Review ready');
});

test('The group buttons count what one click covers', () => {
  const ready = { author: 'alice-dev', review: 'approved' as const, merge: 'clean' as const, mergeStatus: 'clean', mergeable: true, unresolvedThreads: 0 };
  const r = { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() };
  const label = (over: Partial<Record<number, Partial<PrInput>>>) => {
    const { prs, keys } = six(over);
    const g = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys)[0]!;
    return (buildFocus({ item: g, now: G_NOW }).decision?.buttons ?? []).map((a) => a.label);
  };
  const fresh = { myActivityAt: '', lastCommitAt: '' };
  assert.deepEqual(label({ 1: fresh, 4: fresh, 5: fresh, 6: fresh }), ['Review all 6']);
  assert.deepEqual(label({}), ['Review remaining 5']);
  assert.deepEqual(label({ 1: ready, 2: ready, 3: ready, 4: r, 5: r, 6: r }), ['Merge all 3']);
  assert.deepEqual(label({ 1: ready, 2: ready, 3: ready, 4: ready, 5: ready, 6: ready }), ['Merge all 6']);
  assert.deepEqual(label({ 1: r, 2: r, 3: r, 4: r, 5: r, 6: r }), [], 'nothing to do: no card');
});

import { overflowTones, STACK_MAX } from './render.js';

test('The overflow mark\'s three dots take their colours by share: 70% yellow and 30% green is 2 yellow and 1 green', () => {
  assert.deepEqual(overflowTones([{ tone: 'yellow', count: 35 }, { tone: 'green', count: 15 }]), ['yellow', 'yellow', 'green'], '50 repos, 70% yellow');
  assert.deepEqual(overflowTones([{ tone: 'green', count: 9 }]), ['green', 'green', 'green']);
  assert.deepEqual(overflowTones([{ tone: 'red', count: 1 }, { tone: 'yellow', count: 1 }, { tone: 'green', count: 1 }]), ['red', 'yellow', 'green']);
  assert.deepEqual(overflowTones([{ tone: 'green', count: 2 }, { tone: 'yellow', count: 1 }, { tone: 'yellow', count: 1 }]), ['yellow', 'yellow', 'green'], 'tags of one colour add up (2 and 2); a tie goes to the more urgent colour');
  assert.deepEqual(overflowTones([{ tone: 'green', count: 4 }, { tone: 'yellow', count: 1 }, { tone: 'yellow', count: 1 }]), ['yellow', 'green', 'green']);
  assert.deepEqual(overflowTones([]), []);
  assert.equal(overflowTones([{ tone: 'blue', count: 3 }, { tone: 'grey', count: 4 }, { tone: 'red', count: 2 }, { tone: 'green', count: 1 }]).length, 3);
});

test('Dots stack one on top of the other; 2026-10-23: instead of tags, a collapsed group shows three dots coloured by each colour\'s share of its PRs', () => {
  const blocked = { author: 'alice-dev', merge: 'conflicts' as const };
  const failing = { author: 'alice-dev', ci: 'failing' as const };
  const ready = { author: 'alice-dev', review: 'approved' as const, merge: 'clean' as const, mergeStatus: 'clean', mergeable: true, unresolvedThreads: 0 };
  // Six states over six PRs: Blocked, CI failed, Needs review, Re-review, Ready to merge, Reviewed.
  const { prs, keys } = six({ 1: blocked, 2: failing, 5: ready, 6: { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() } });
  const g = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys)[0]!;
  assert.ok(g.tags!.length > STACK_MAX, g.tags!.map((t) => t.label).join(', '));
  const html = renderGroup(g, undefined, false);
  const share = /<span class="p share">([\s\S]*?)<\/span><\/div>/.exec(html)![1]!;
  assert.doesNotMatch(share, /class="pill /, 'no tags');
  const mark = /<span class="more3" role="img" aria-label="([^"]*)" title="[^"]*">((?:<i class="tone-[a-z]+"><\/i>)+)<\/span>/.exec(share)!;
  assert.ok(mark, 'only the three-dot mark');
  const tones = [...mark[2]!.matchAll(/tone-([a-z]+)/g)].map((m) => m[1]);
  assert.equal(tones.length, 3, 'three dots');
  assert.deepEqual(tones, overflowTones(g.tags!), 'coloured by each colour\'s share of the PRs (largest remainder)');
  assert.equal(mark[1], g.tags!.map((t) => `${t.count} ${t.label}`).join(', '), 'its tooltip lists every state with its count');
  // Six PRs: 2 red (blocked, CI failed), 2 yellow (needs review, re-review), 2 green: one dot of each.
  assert.deepEqual([...tones].sort(), ['green', 'red', 'yellow']);
  assert.ok(COCKPIT_CSS_G.includes('.row.prgroup .dots { flex: none; display: inline-flex; flex-direction: column;'), 'dots one on top of the other');
});

import { reviewBarOf, logEvent } from './focus.js';
import type { WorkRecord as WR } from './ledger.js';

test('A reviewable item has the review\'s bar (not the Dev pipeline\'s): it follows the review, waits at Validate & post, all done once posted', () => {
  const { prs, keys } = six();
  const rec = (over: Partial<WR>): WR => ({ id: 'agent:review:ABC-1', kind: 'agent', agent: 'review', key: 'ABC-1', title: 'x', status: 'running', startedAt: 0, updatedAt: G_NOW, ...over });
  const items = (finished: boolean) => buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs, runs: [{ key: 'ABC-1', title: 'x', status: finished ? 'done' : 'running', dispatch: { agent: 'review', ...(finished ? { finished: true } : {}) } }] }).items;
  const g = groupByTicket(items(false), keys)[0]!;
  const names = (b: ReturnType<typeof reviewBarOf>) => b!.map((s) => s.name);
  const states = (b: ReturnType<typeof reviewBarOf>) => b!.map((s) => s.state);
  const bar = reviewBarOf(g, rec({ reviewStep: 2 }));
  assert.deepEqual(names(bar), ['Description & criteria', 'Check out all involved repos', 'Code, quality, intent, edge cases', 'Verdict', 'Validate & post']);
  assert.deepEqual(states(bar), ['done', 'done', 'current', 'todo', 'todo']);
  assert.deepEqual(states(reviewBarOf(groupByTicket(items(true), keys)[0]!, rec({ status: 'done', finished: true, reviewStep: 3 }))), ['done', 'done', 'done', 'done', 'waiting']);
  assert.equal(reviewBarOf(groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys)[0]!, undefined), undefined, 'no review started: no bar');
  const r = { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() };
  const posted = six({ 2: r, 3: r, 4: r, 5: r, 6: r });
  const all = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs: posted.prs }).items, posted.keys)[0]!;
  assert.deepEqual(states(reviewBarOf(all, rec({ status: 'done', finished: true, responded: true }))), ['done', 'done', 'done', 'done', 'done'], 'every PR posted: done (and the group is under Watching)');
  assert.equal(all.group, 'watching');
  const one = buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs: [prs[1]!] }).items[0]!;
  assert.equal(names(reviewBarOf(one, rec({ reviewStep: 1 })))[1], 'Check out the repo');
  const f = buildFocus({ item: g, now: G_NOW, record: rec({ reviewStep: 1 }) });
  assert.ok(!f.bar!.some((s) => s.name === 'Research' || s.name === 'Planning'), 'not the Dev pipeline\'s steps');
});

test('A group\'s Activity is one timeline of all its PRs and its review, the most recent first; earlier days show their date', () => {
  const { prs, keys } = six();
  const g = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys)[0]!;
  const f = buildFocus({
    item: g,
    now: G_NOW,
    tab: 'activity',
    groupTimeline: [
      { at: G_NOW - 3 * 86_400_000, text: 'r1#1 opened by bob-dev' },
      { at: G_NOW - 60_000, text: 'r2#2: your review', tone: 'green' },
      { at: G_NOW - 2 * 3_600_000, text: 'r3#3: last commit' },
    ],
  });
  const rows = f.tabs!.activity.rows;
  assert.deepEqual(rows.map((r) => r.text), ['r2#2: your review', 'r3#3: last commit', 'r1#1 opened by bob-dev']);
  assert.match(rows[2]!.t!, /^\d{1,2} [A-Z][a-z]{2}$/, 'an earlier day shows its date');
  assert.match(rows[0]!.t!, /^\d\d:\d\d$/);
  assert.deepEqual(logEvent('14:05 [jobs-dev] wrote it', G_NOW).text, 'wrote it');
});

test('The expanded group lists its PRs only (the review is the group itself)', () => {
  const { prs, keys } = six();
  const items = buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs, runs: [{ key: 'ABC-1', title: 'x', status: 'done', dispatch: { agent: 'review', finished: true } }] }).items;
  const g = groupByTicket(items, keys)[0]!;
  const html = renderGroup(g, undefined, true);
  const kids = /<div class="kids"[^>]*>([\s\S]*)<\/div>$/.exec(html)![1]!;
  assert.equal((kids.match(/data-act="select"/g) ?? []).length, 6, 'six PR rows, no row for the review');
});

test('When a review is due again (new commits after it, or after it was posted) the review steps start over', () => {
  const { prs, keys } = six();
  const g = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys)[0]!;
  const rec = (over: Partial<WR>): WR => ({ id: 'agent:review:ABC-1', kind: 'agent', agent: 'review', key: 'ABC-1', title: 'x', status: 'done', finished: true, reviewStep: 3, startedAt: 0, updatedAt: G_NOW - 3_600_000, ...over });
  const states = (b: ReturnType<typeof reviewBarOf>) => b!.map((s) => s.state);
  assert.deepEqual(states(reviewBarOf(g, rec({}), G_NOW - 7_200_000)), ['done', 'done', 'done', 'done', 'waiting'], 'drafted after the last commit: waits to be posted');
  assert.deepEqual(states(reviewBarOf(g, rec({}), G_NOW - 60_000)), ['todo', 'todo', 'todo', 'todo', 'todo'], 'new commits since: starts over');
  assert.deepEqual(states(reviewBarOf(g, rec({ responded: true }), undefined)), ['todo', 'todo', 'todo', 'todo', 'todo'], 'posted, and due again: starts over');
  assert.deepEqual(states(reviewBarOf(g, rec({ status: 'running', finished: false, reviewStep: 2 }), G_NOW - 60_000)), ['done', 'done', 'current', 'todo', 'todo'], 'a review running now keeps its steps');
});

test('5 PRs, 2 ready to merge and 3 under review in the chat: the group is Running; the verdict moves it to Needs you; all posted, Watching', () => {
  const reviewed = { myActivityAt: new Date(G_NOW - 1000).toISOString(), lastCommitAt: new Date(G_NOW - 5000).toISOString() };
  const ready = { ...reviewed, review: 'approved' as const, merge: 'clean' as const, mergeStatus: 'clean', mergeable: true, unresolvedThreads: 0 };
  const prs = [1, 2, 3, 4, 5].map((n) => gpr(`${H}/r${n}`, n, `[ABC-1] part ${n}`, n <= 2 ? ready : {}));
  const keys = Object.fromEntries(prs.map((p) => [`${p.repo}#${p.number}`, 'ABC-1']));
  const at = (status: 'running' | 'done', finished = false) =>
    groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs, runs: [{ key: 'ABC-1', title: 'x', status, dispatch: { agent: 'review', ...(finished ? { finished: true } : {}) } }] }).items, keys)[0]!;
  const running = at('running');
  assert.equal(running.group, 'running', 'ready-to-merge PRs do not hold it in Watching, nor the reviewed ones in Needs you');
  assert.deepEqual(running.tags!.map((t) => [t.label, t.count]), [['In review', 3], ['Ready to merge', 2]]);
  assert.deepEqual((buildFocus({ item: running, now: G_NOW }).decision?.buttons ?? []).map((b) => b.label), ['Merge all 2'], 'no second review while one runs');
  assert.equal(at('done', true).group, 'needs-you', 'the verdict is out: validate and post');
});

test('A group\'s header has Open the review chat and Open on GitHub (every PR); a PR of the group opened alone keeps its own link', () => {
  const g = groupByTicket(gq().items, gkeys).find((i) => i.kind === 'prgroup')!;
  const html = renderFocus(buildFocus({ item: g, now: G_NOW }));
  const header = html.slice(0, html.indexOf('</section>'));
  assert.match(header, /data-act="chat-open"[^>]*>Open the review chat<\/button>/);
  assert.match(header, /data-act="group-open-urls"[^>]*>Open on GitHub<\/button>/);
  const child = g.children![0]!;
  const one = buildFocus({ item: child, now: G_NOW });
  assert.deepEqual(one.actions.filter((a) => a.id.startsWith('open-pr') || a.id === 'group-open-urls').map((a) => a.id), ['open-pr-url']);
});


const brs = (n: number, author = 'alice-dev') =>
  Array.from({ length: n }, (_, i) => ({ repo: `h.example.test/acme/r${i}`, branch: `feature/ABC-9-part-${i}`, ahead: 2, author, at: new Date(G_NOW - 1000 * i).toISOString() }));

test('1 open PR and 6 more branches with changes: the ticket and its PR are ONE collapsed item, in Running, until every branch has a PR', () => {
  const branches = brs(7);
  const q = buildQueue({
    now: G_NOW,
    me: { github: 'alice-dev', jira: 'alice-dev' },
    prs: [gpr('h.example.test/acme/r0', 11, '[ABC-9] part 0', { author: 'alice-dev', headRef: 'feature/ABC-9-part-0', ci: 'failing' })],
    tickets: [{ key: 'ABC-9', summary: 'The multi-repo change', status: 'To Do', assignee: 'alice-dev', recent: 'updated', labels: [], branches }],
  });
  const items = groupByTicket(q.items, { 'h.example.test/acme/r0#11': 'ABC-9' });
  assert.equal(items.length, 1, items.map((i) => i.id).join(', '));
  const g = items[0]!;
  assert.equal(g.kind, 'prgroup');
  assert.equal(g.group, 'running', 'Running while branches have no PR, even with a failing check on the one PR');
  assert.equal(g.title, 'The multi-repo change');
  assert.equal(g.meta, '1 pull request · 6 branches without one · 7 repos');
  // each branch without a PR is a row of the item too.
  // fix 68 and fix 69 (updated on purpose): each branch without a PR is a row; the ticket is the item itself, not a child row.
  assert.deepEqual(g.children!.map((c) => c.kind).sort(), ['branch', 'branch', 'branch', 'branch', 'branch', 'branch', 'pr']);
  assert.equal(g.ticketRow?.kind, 'ticket');
  assert.deepEqual(g.children!.filter((c) => c.kind === 'branch').map((c) => c.key).sort(), branches.slice(1).map((b) => b.branch).sort());
  assert.match(g.ticketRow!.reason, /1 pull request open, 6 branches still without one/);
  const f = buildFocus({ item: g, now: G_NOW, branches, groupRows: [] });
  assert.equal(f.tabs!.pr.rows.filter((r) => r.chip === 'No pull request yet').length, 7, 'with no PR row read, every branch is listed');
});

test('every branch has its PR: the ticket gives way, and the group is Needs you on a failing check, else Watching', () => {
  const branches = brs(2);
  const prs = (ci: PrInput['ci']) => [
    gpr('h.example.test/acme/r0', 11, '[ABC-9] part 0', { author: 'alice-dev', headRef: 'feature/ABC-9-part-0', ci }),
    gpr('h.example.test/acme/r1', 12, '[ABC-9] part 1', { author: 'alice-dev', headRef: 'feature/ABC-9-part-1' }),
  ];
  const keys = { 'h.example.test/acme/r0#11': 'ABC-9', 'h.example.test/acme/r1#12': 'ABC-9' };
  const at = (ci: PrInput['ci']) => groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, prs: prs(ci), tickets: [{ key: 'ABC-9', summary: 'x', status: 'In Progress', assignee: 'alice-dev', branches }] }).items, keys);
  const failing = at('failing');
  assert.equal(failing.length, 1);
  assert.deepEqual(failing[0]!.children!.map((c) => c.kind), ['pr', 'pr']);
  assert.equal(failing[0]!.group, 'needs-you');
  assert.equal(at('passing')[0]!.group, 'watching');
});

test('a collapsed item moves as a whole: Running beats Needs you (a review agent at work on one PR, another PR needing the person)', () => {
  const q = buildQueue({
    now: G_NOW,
    me: { github: 'alice-dev' },
    prs: [gpr('h.example.test/acme/api', 1, '[ABC-1] api'), gpr('h.example.test/acme/web', 2, '[ABC-1] web', { author: 'alice-dev', ci: 'failing' })],
    runs: [{ repo: 'h.example.test/acme/api', title: 'x', status: 'running', dispatch: { agent: 'review', number: 1 } }],
  });
  const g = groupByTicket(q.items, { 'h.example.test/acme/api#1': 'ABC-1', 'h.example.test/acme/web#2': 'ABC-1' }).find((i) => i.kind === 'prgroup')!;
  assert.ok(g.children!.some((c) => c.group === 'needs-you'));
  assert.equal(g.group, 'running');
});


test('a ticket with branches and no pull request is ONE collapsed item; each branch row shows its name and its commits ahead', () => {
  const q = buildQueue({
    now: G_NOW,
    me: { github: 'alice-dev', jira: 'alice-dev' },
    tickets: [{ key: 'ABC-9', summary: 'Two repos of work', status: 'In Progress', assignee: 'carol', recent: 'updated', labels: [], branches: [{ repo: 'h.example.test/acme/api', branch: 'feature/ABC-9-api', ahead: 2, behind: 3, base: 'main', author: 'carol' }, { repo: 'h.example.test/acme/web', branch: 'feature/ABC-9-web', ahead: 1, author: 'carol' }] }],
  });
  const items = groupByTicket(q.items, {});
  assert.equal(items.length, 1);
  const g = items[0]!;
  assert.equal(g.kind, 'prgroup');
  assert.equal(g.meta, '2 branches, no pull request yet · 2 repos');
  assert.equal(g.group, 'watching');
  const brs = g.children!.filter((c) => c.kind === 'branch');
  // fix 70 (updated on purpose): the pill is the ticket's own state, not "+N commits".
  assert.deepEqual(brs.map((b) => [b.key, b.state]), [['feature/ABC-9-api', 'In Progress by Other'], ['feature/ABC-9-web', 'In Progress by Other']]);
  assert.ok(g.reason.includes('2 branch without a pr'), g.reason);
  // the branch's focus: a takeover-like card that joins the branch, its files in Diff, its commits in Activity, no PR yet
  const f = buildFocus({
    item: brs[0]!,
    now: G_NOW,
    branchView: { commits: [{ sha: 'abc1234', message: 'Add the role', author: 'carol', at: new Date(G_NOW - 1000).toISOString() }], url: 'https://h.example.test/acme/api/tree/feature/ABC-9-api', assignee: 'carol' },
    diffFiles: [{ pr: 'branch:h.example.test/acme/api#feature/ABC-9-api', repo: 'h.example.test/acme/api', path: 'infra/role.tf', added: 12, removed: 1 }],
  });
  assert.equal(f.tab, 'diff');
  assert.equal(f.decision!.title, 'carol is working on this branch');
  // fix 71: short; ahead and behind its default branch; Join only (the Diff tab is a click away).
  // Join or Takeover THIS branch only.
  assert.equal(f.decision!.text, "2 commits ahead of main, 3 behind. No pull request yet. Join to pair on this branch in its own worktree, or take it over to continue only this branch; the ticket's other branches stay as they are.");
  assert.deepEqual(f.decision!.buttons.map((b) => b.id), ['branch-join', 'branch-takeover']);
  assert.equal(f.bar, undefined, 'no pipeline milestones for a branch');
  assert.deepEqual(f.actions.map((a) => a.id), ['open-pr-url'], 'the header opens it on GitHub; Join is the card\'s button');
  assert.equal(f.decision!.label, 'In progress by carol');
  assert.deepEqual(f.tabs!.diff.rows.map((r) => [r.text, r.file?.added, r.file?.removed]), [['infra/role.tf', 12, 1]]);
  assert.deepEqual(f.tabs!.activity.rows.map((r) => r.text), ['Add the role']);
  assert.equal(f.tabs!.pr.rows[0]!.chip, 'No pull request yet');
  const html = renderFocus(f);
  assert.match(html, /<span class="lbl tl">In progress by carol<\/span>/);
  assert.match(html, /class="act primary" data-act="branch-join"[^>]*>Join this branch<\/button>/);
});

test('The collapsed item is the ticket: its children are its PRs and branches only, while the ticket still sets its place and dots', () => {
  const q = buildQueue({
    now: G_NOW,
    me: { github: 'alice-dev', jira: 'alice-dev' },
    prs: [gpr('h.example.test/acme/api', 1, '[ABC-9] api', { headRef: 'feature/ABC-9-api', review: 'approved', myApproved: true })],
    tickets: [{ key: 'ABC-9', summary: 'The whole change', status: 'In Progress', assignee: 'carol', recent: 'updated', labels: [], branches: [{ repo: 'h.example.test/acme/web', branch: 'feature/ABC-9-web', ahead: 1, author: 'carol' }] }],
  });
  const g = groupByTicket(q.items, { 'h.example.test/acme/api#1': 'ABC-9' }).find((i) => i.kind === 'prgroup')!;
  assert.ok(!g.children!.some((c) => c.kind === 'ticket'));
  assert.deepEqual(g.children!.map((c) => c.kind).sort(), ['branch', 'pr']);
  assert.equal(g.title, 'The whole change');
  assert.ok(g.tags!.some((t) => t.label === 'In Progress by Other'), 'the ticket still counts for the tags and dots');
  assert.ok(!renderQueue({ queue: { ...q, items: [g] }, filter: 'all', query: '', showIgnored: false, now: G_NOW, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2.0.0' }, expanded: [g.id] } as never).includes('data-id="ABC-9"'), 'no ticket row inside the open item');
});


const pairQ = (over: { joined?: boolean; takenOver?: boolean; branchJoined?: boolean; assignee?: string; prs?: PrInput[] } = {}) =>
  buildQueue({
    now: G_NOW,
    me: { github: 'alice-dev', jira: 'alice-dev' },
    prs: over.prs ?? [],
    tickets: [
      {
        key: 'ABC-9',
        summary: 'The whole change',
        status: 'In Progress',
        assignee: over.assignee ?? 'carol',
        recent: 'updated', labels: [],
        ...(over.joined ? { joined: true } : {}),
        ...(over.takenOver ? { takenOver: true } : {}),
        branches: [
          { repo: 'h.example.test/acme/api', branch: 'feature/ABC-9-api', ahead: 2, author: 'carol', ...(over.branchJoined ? { joined: true } : {}) },
          { repo: 'h.example.test/acme/web', branch: 'feature/ABC-9-web', ahead: 1, author: 'carol' },
        ],
      },
    ],
  });

test('a joined branch is Running "Joined" (its owner kept), the rest stays In Progress by Other, and the collapsed item goes to Running', () => {
  const items = groupByTicket(pairQ({ branchJoined: true }).items, {});
  const g = items[0]!;
  assert.equal(g.group, 'running');
  const brs = g.children!.filter((c) => c.kind === 'branch');
  assert.deepEqual(brs.map((b) => [b.key, b.state, b.group]).sort(), [['feature/ABC-9-api', 'Joined', 'running'], ['feature/ABC-9-web', 'In Progress by Other', 'watching']]);
  assert.equal(g.ticketRow!.state, 'In Progress by Other', 'the ticket stays its owner\'s');
  const f = buildFocus({ item: brs.find((b) => b.state === 'Joined')!, now: G_NOW });
  assert.equal(f.decision!.label, 'Joined · carol keeps it');
  assert.deepEqual(f.decision!.buttons.map((b) => b.id), ['branch-takeover'], 'no Join button once joined; Takeover this branch stays (updated on purpose)');
});

test('a joined ticket is Running "Joined" with all its branches; once the owner opens a PR for every branch, the PRs stand for it', () => {
  const joined = groupByTicket(pairQ({ joined: true }).items, {})[0]!;
  assert.equal(joined.group, 'running');
  assert.equal(joined.ticketRow!.state, 'Joined');
  assert.ok(joined.children!.every((c) => c.state === 'Joined'));
  const prs = [
    gpr('h.example.test/acme/api', 1, '[ABC-9] api', { author: 'carol', headRef: 'feature/ABC-9-api' }),
    gpr('h.example.test/acme/web', 2, '[ABC-9] web', { author: 'carol', headRef: 'feature/ABC-9-web' }),
  ];
  const afterPrs = groupByTicket(pairQ({ joined: true, prs }).items, { 'h.example.test/acme/api#1': 'ABC-9', 'h.example.test/acme/web#2': 'ABC-9' })[0]!;
  assert.deepEqual(afterPrs.children!.map((c) => c.kind), ['pr', 'pr']);
  assert.equal(afterPrs.group, 'needs-you', 'its PRs need my review now');
});

test('a ticket I took over is mine (Running, In Progress), even though the commits so far are its previous owner\'s', () => {
  const g = groupByTicket(pairQ({ takenOver: true, assignee: 'alice-dev' }).items, {})[0]!;
  assert.equal(g.group, 'running');
  assert.equal(g.ticketRow!.state, 'In Progress');
  const notTaken = groupByTicket(pairQ({ assignee: 'alice-dev' }).items, {})[0]!;
  assert.equal(notTaken.ticketRow!.state, 'In Progress by Other', 'without the takeover, someone else\'s commits make it theirs (fix 67)');
});

test('Join this ticket and Takeover everything are offered on a collapsed item that is not mine; joined hides Join', () => {
  // in the focus CARD, never the header (the header keeps Open the review chat and Open on GitHub).
  const g = groupByTicket(pairQ().items, {})[0]!;
  const card = (f: ReturnType<typeof buildFocus>) => (f.decision?.buttons ?? []).map((a) => a.id);
  const gf = buildFocus({ item: g, now: G_NOW, whole: { key: 'ABC-9', joined: false } });
  assert.deepEqual(card(gf), ['ticket-join', 'ticket-takeover'], 'nothing to review: Join this ticket comes first');
  assert.equal(gf.decision!.buttons[0]!.primary, true);
  assert.equal(gf.decision!.label, 'In progress by carol');
  assert.ok(!gf.actions.some((a) => a.id === 'ticket-join' || a.id === 'ticket-takeover'));
  const head = renderFocus(gf).split('</section>')[0]!;
  assert.doesNotMatch(head, /ticket-join|ticket-takeover/);
  assert.match(renderFocus(gf), /<section class="decision[^"]*">[\s\S]*data-act="ticket-join"[^>]*>Join this ticket<\/button>[\s\S]*data-act="ticket-takeover"[^>]*>Takeover everything<\/button>/);
  const pr = gq().items.find((i) => i.kind === 'pr')!;
  // a PR is taken over as its branch (fix 82); with no PR row there is no branch to name, so nothing.
  assert.ok(!card(buildFocus({ item: pr, now: G_NOW, whole: { key: 'ABC-1', joined: true } })).some((id) => /^(ticket|branch)-/.test(id)));
  assert.ok(!card(buildFocus({ item: pr, now: G_NOW })).includes('ticket-takeover'), 'mine (no whole): nothing to take');
});

test('The collapsed item that needs my review offers Review first, then Join this ticket and Take over; a branch card carries them after Join this branch', () => {
  const prs = [
    gpr('h.example.test/acme/api', 1, '[ABC-9] api', { author: 'carol', headRef: 'feature/ABC-9-api' }),
    gpr('h.example.test/acme/web', 2, '[ABC-9] web', { author: 'carol', headRef: 'feature/ABC-9-web' }),
  ];
  const g = groupByTicket(pairQ({ joined: true, prs }).items, { 'h.example.test/acme/api#1': 'ABC-9', 'h.example.test/acme/web#2': 'ABC-9' })[0]!;
  const gf = buildFocus({ item: g, now: G_NOW, whole: { key: 'ABC-9', joined: false } });
  assert.deepEqual(gf.decision!.buttons.map((b) => [b.id, b.primary === true]), [['group-review', true], ['ticket-join', false], ['ticket-takeover', false]]);
  const br = groupByTicket(pairQ().items, {})[0]!.children!.find((c) => c.kind === 'branch')!;
  const bf = buildFocus({ item: br, now: G_NOW, whole: { key: 'ABC-9', joined: false } });
  assert.deepEqual(bf.decision!.buttons.map((b) => b.id), ['branch-join', 'branch-takeover'], 'updated on purpose (fix 82): this branch only');
  assert.ok(!bf.actions.some((a) => a.id.startsWith('ticket-')), 'the branch header keeps Open on GitHub only');
});

test('Jira-to-GitHub matching: my own branch offers no Join or Takeover; its card says it is mine', () => {
  const br = groupByTicket(pairQ().items, {})[0]!.children!.find((c) => c.kind === 'branch')!;
  const own = buildFocus({ item: { ...br, mine: true }, now: G_NOW, whole: { key: 'ABC-9', joined: false } });
  assert.deepEqual(own.decision!.buttons, []);
  assert.equal(own.decision!.title, 'Your branch');
  assert.equal(own.decision!.label, 'In progress by you');
  const noWhole = buildFocus({ item: { ...br, mine: true }, now: G_NOW });
  assert.ok(!(noWhole.decision?.buttons ?? []).some((b) => /^(branch|ticket)-/.test(b.id)), 'not even through the row\'s own ticket key');
});

test('A branch or a PR is joined or taken over on its own (Join / Takeover this branch); the ticket as a whole is Join this ticket / Takeover everything', () => {
  const g = groupByTicket(pairQ().items, {})[0]!;
  const card = (f: ReturnType<typeof buildFocus>) => (f.decision?.buttons ?? []).map((a) => [a.id, a.label, a.data ?? '']);
  assert.deepEqual(card(buildFocus({ item: g, now: G_NOW, whole: { key: 'ABC-9', joined: false } })), [['ticket-join', 'Join this ticket', 'ABC-9'], ['ticket-takeover', 'Takeover everything', 'ABC-9']]);
  const br = g.children!.find((c) => c.kind === 'branch')!;
  assert.deepEqual(card(buildFocus({ item: br, now: G_NOW, whole: { key: 'ABC-9', joined: false } })).map((b) => b.slice(0, 2)), [['branch-join', 'Join this branch'], ['branch-takeover', 'Takeover this branch']]);
  const prItem = gq().items.find((i) => i.kind === 'pr' && i.ref.number === 1)!;
  const row = { key: 'h.example.test/acme/api#1', repo: 'h.example.test/acme/api', number: 1, title: '[ABC-1] api part', author: 'bob-dev', url: '', ageDays: 1, headSha: 'h', headRef: 'feature/ABC-1-api', draft: false, ci: 'passing' as const, failingChecks: [], review: 'none' as const, pendingReviewers: [], merge: 'clean' as const, mine: false, reviewRequested: true, needsAttention: false, attention: [], changed: [] };
  const pf = buildFocus({ item: prItem, now: G_NOW, pr: row, whole: { key: 'ABC-1', joined: false } });
  assert.deepEqual(card(pf).slice(-2), [['branch-join', 'Join this branch', 'h.example.test/acme/api#feature/ABC-1-api'], ['branch-takeover', 'Takeover this branch', 'h.example.test/acme/api#feature/ABC-1-api']]);
  assert.ok(!card(pf).some((b) => b[0] === 'ticket-takeover'), 'a PR is not the whole ticket');
  const joined = buildFocus({ item: prItem, now: G_NOW, pr: row, whole: { key: 'ABC-1', joined: false, branchJoined: true } });
  assert.deepEqual(card(joined).slice(-1).map((b) => b[0]), ['branch-takeover'], 'joined: only Takeover this branch is left');
});

test('A ticket over several repositories: the Diff and Tests tabs are collapsible groups per repository / pull request', () => {
  const g = groupByTicket(gq().items, gkeys).find((i) => i.kind === 'prgroup')!;
  const api = 'h.example.test/acme/api';
  const web = 'h.example.test/acme/web';
  const diffFiles = [
    { pr: `${api}#1`, repo: api, path: 'src/a.ts', added: 3, removed: 1 },
    { pr: `${api}#1`, repo: api, path: 'src/b.ts', added: 2, removed: 0 },
    { pr: `${web}#2`, repo: web, path: 'app/c.tsx', added: 5, removed: 4 },
  ];
  const f = buildFocus({ item: g, now: G_NOW, tab: 'diff', diffFiles, groupStatus: { [`${web}#2`]: { ci: 'failing', checks: [{ name: 'build', conclusion: 'success' }, { name: 'lint', conclusion: 'failure' }, { name: 'e2e', conclusion: null }, { name: 'docs', conclusion: 'skipped' }] } as never } });
  const d = f.tabs!.diff;
  assert.deepEqual(d.rows, []);
  assert.deepEqual(d.groups!.map((x) => [x.id, x.title, x.added, x.removed, x.rows.map((r) => r.text)]), [
    [`diff:${api}#1`, 'acme/api#1', 5, 1, ['src/a.ts', 'src/b.ts']],
    [`diff:${web}#2`, 'acme/web#2', 5, 4, ['app/c.tsx']],
  ]);
  const html = renderFocus(f);
  assert.match(html, /<details class="tgroup" data-key="diff:[^"]+#1"><summary><i class="chev" aria-hidden="true"><svg[^>]*><path d="M4 6l4 4 4-4"><\/path><\/svg><\/i><span class="gt mono">acme\/api#1<\/span>[\s\S]*?<span class="gn">2 files<\/span><span class="add mono tone-green">\+5<\/span><span class="del mono tone-red">-1<\/span><\/summary><ul class="rows">/);
  assert.match(html, /data-act="diff-file" data-data="[^"]+#1\|src\/a\.ts"/, 'each file still opens its changes');
  const t = buildFocus({ item: g, now: G_NOW, tab: 'tests', groupStatus: { [`${web}#2`]: { ci: 'failing', checks: [{ name: 'build', conclusion: 'success' }, { name: 'lint', conclusion: 'failure' }, { name: 'e2e', conclusion: null }, { name: 'docs', conclusion: 'skipped' }] } as never } }).tabs!.tests;
  const webGroup = t.groups!.find((x) => x.title === 'acme/web#2')!;
  assert.deepEqual([webGroup.chip, webGroup.tone], ['Not passed', 'red']);
  assert.deepEqual(webGroup.rows.map((r) => [r.text, r.chip, r.tone]), [['lint', 'Failed', 'red'], ['e2e', 'Running', 'blue'], ['build', 'Passed', 'green']], 'failed, running, then passed; skipped is not shown');
  const apiGroup = t.groups!.find((x) => x.title === 'acme/api#1')!;
  assert.deepEqual([apiGroup.chip, apiGroup.rows.length], ['Not read yet', 1], 'not listed, not read: one line says so');
});

test('My own ticket as a whole: a card coloured by where it stands (red > blue > yellow > green), Resume, Open remaining PRs; no review chat', () => {
  const api = 'h.example.test/acme/api';
  const web = 'h.example.test/acme/web';
  const mine = (over: Partial<PrInput> = {}) => gpr(api, 1, '[ABC-7] api', { author: 'alice-dev', headRef: 'feature/ABC-7-x', ...over });
  const groupOf = (prs: PrInput[]) => groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs: [...prs, gpr(web, 2, '[ABC-7] web', { author: 'alice-dev', headRef: 'feature/ABC-7-x' })] }).items, { [`${api}#1`]: 'ABC-7', [`${web}#2`]: 'ABC-7' }).find((i) => i.kind === 'prgroup')!;
  const branches = [{ repo: 'h.example.test/acme/ios', branch: 'feature/ABC-7-x', ahead: 2, base: 'main', url: 'https://h.example.test/acme/ios/tree/feature/ABC-7-x' }];
  const f = (g: ReturnType<typeof groupOf>, b = branches) => buildFocus({ item: g, now: G_NOW, ownTicket: true, ticketTitle: 'Retry the cache', branches: b });
  const dev = f(groupOf([mine()]));
  assert.equal(dev.decision!.tone, 'blue');
  assert.equal(dev.decision!.label, 'Still in development');
  assert.match(dev.decision!.text, /^2 pull requests are open; 1 branch with changes has none yet \(ios\)\.$/);
  assert.deepEqual(dev.decision!.buttons.map((b) => [b.id, b.label]), [['group-resume', 'Resume'], ['group-open-remaining', 'Open the remaining PR']]);
  assert.equal(dev.decision!.buttons[1]!.data, 'https://h.example.test/acme/ios/compare/main...feature%2FABC-7-x?expand=1&title=%5BABC-7%5D%20-%20Retry%20the%20cache');
  assert.deepEqual(dev.actions.map((a) => a.id), ['group-open-urls'], 'no review chat on my own work');
  assert.match(renderFocus(dev), /<section class="decision tone-blue">/);
  assert.equal(f(groupOf([mine({ ci: 'failing' })])).decision!.tone, 'red', 'broken beats everything');
  assert.equal(f(groupOf([mine({ review: 'changes_requested' })]), []).decision!.tone, 'yellow');
  const waiting = f(groupOf([mine()]), []);
  assert.deepEqual([waiting.decision!.tone, waiting.decision!.label, waiting.decision!.buttons.length], ['green', 'Waiting for reviews', 0]);
  const running = f(groupOf([mine({ ci: 'pending' })]), []);
  assert.deepEqual([running.decision!.tone, running.decision!.label], ['blue', 'Pipelines Running'], 'pipelines still running keep the ticket blue');
  assert.equal(groupOf([mine({ ci: 'pending' })]).group, 'watching', 'and in Watching until they pass or fail');
  assert.deepEqual(chatTargetOf(groupOf([mine()]), { ownTicket: true }), { role: 'dev', key: 'ABC-7' });
  assert.equal(newPrUrl({ branch: 'x' }, 't'), undefined, 'no branch page, no link');
  assert.equal(newPrUrl({ branch: 'b', url: 'https://h.example.test/o/r/tree/b' }, 'T'), 'https://h.example.test/o/r/compare/b?expand=1&title=T');
});

test('My ticket\'s drafts whose pipelines passed: "Mark all N ready for review" next to Resume; a running draft is left out', () => {
  const at = (n: number) => `h.example.test/acme/r${n}`;
  const draft = (n: number, over: Partial<PrInput> = {}) => gpr(at(n), n, `[ABC-7] part ${n}`, { author: 'alice-dev', headRef: 'feature/ABC-7-x', draft: true, ...over });
  const keys = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`${at(n)}#${n}`, 'ABC-7']));
  const card = (prs: PrInput[]) => {
    const g = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs }).items, keys).find((i) => i.kind === 'prgroup')!;
    return buildFocus({ item: g, now: G_NOW, ownTicket: true, ticketTitle: 'Mocked E2E', branches: [] }).decision!;
  };
  const many = card([draft(1), draft(2), draft(3), draft(4, { ci: 'pending' }), gpr(at(5), 5, '[ABC-7] devops', { author: 'alice-dev', headRef: 'feature/ABC-7-x' })]);
  assert.deepEqual(many.buttons.map((b) => [b.id, b.label]), [['group-resume', 'Resume'], ['group-pr-ready', 'Mark all 3 ready for review']]);
  const ready = many.buttons[1]!;
  assert.deepEqual(ready.data!.split(' ').sort(), [`${at(1)}#1`, `${at(2)}#2`, `${at(3)}#3`]);
  assert.match(ready.title!, /ABC-7 is ordered to In Review\. 1 draft is still running and is left as it is\.$/);
  const one = card([draft(1), gpr(at(5), 5, '[ABC-7] devops', { author: 'alice-dev', headRef: 'feature/ABC-7-x' })]);
  assert.deepEqual(one.buttons.map((b) => [b.id, b.label, b.data]), [['group-resume', 'Resume', undefined], ['group-pr-ready', 'Mark #1 ready for review', `${at(1)}#1`]]);
  assert.ok(!card([draft(4, { ci: 'pending' }), draft(3, { ci: 'pending' })]).buttons.some((b) => b.id === 'group-pr-ready'), 'only running drafts: no button');
});

test('The command box finds a ticket by its issue type, labels, components and team', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    tickets: [tk('ABC-1', { issuetype: 'Defect', components: ['checkout'], team: { id: '31415', name: 'Fixture' } }), tk('ABC-2', { issuetype: 'Story', labels: ['infra'] })],
  });
  assert.deepEqual(keysOf(visibleQueue(q, view({ query: 'Defect' }))), ['ABC-1']);
  assert.deepEqual(keysOf(visibleQueue(q, view({ query: 'type:story' }))), ['ABC-2']);
  assert.deepEqual(keysOf(visibleQueue(q, view({ query: 'component:checkout' }))), ['ABC-1']);
  assert.deepEqual(keysOf(visibleQueue(q, view({ query: 'label:infra' }))), ['ABC-2']);
  assert.deepEqual(keysOf(visibleQueue(q, view({ query: 'team:fixture' }))), ['ABC-1']);
});

test('A long log line is clipped in the row and whole in its hover', () => {
  const long = `Self-Review: ${'the error branch now shows the message instead of the raw object; '.repeat(4)}end`;
  const e = logEvent(`11:36 [jobs-dev] ${long}`, Date.UTC(2026, 11, 3, 12));
  assert.ok(e.text.length <= 160 && e.text !== long);
  assert.equal(e.full, long);
  assert.equal(logEvent('11:36 short line', 0).full, undefined);
});

test('A ticket\'s dev run, waiting at the PR stage, joins its pull requests\' group instead of being a second row of the same ticket', () => {
  const runs: RunInput[] = [{ key: 'ABC-1', title: 'ABC-1: three repos', status: 'waiting', gate: 'decision' }];
  const items = groupByTicket(buildQueue({ now: G_NOW, me: { github: 'alice-dev' }, prs: [gpr('h.example.test/acme/api', 1, '[ABC-1] api part'), gpr('h.example.test/acme/web', 2, '[ABC-1] web part'), gpr('h.example.test/acme/ios', 3, '[ABC-1] ios part')], runs }).items, gkeys);
  const abc = items.filter((i) => i.key === 'ABC-1' || i.ref.key === 'ABC-1');
  assert.equal(abc.length, 1, abc.map((i) => `${i.kind}:${i.key}`).join(', '));
  assert.equal(abc[0]!.kind, 'prgroup');
  assert.ok(abc[0]!.children?.some((c) => c.kind === 'run'), 'the run is a row inside the group');
});
