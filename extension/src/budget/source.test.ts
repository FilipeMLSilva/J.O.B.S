// + M2: the portal is the source of truth; J.O.B.S's own credit metrics fill in only when the portal cannot be read and the UI says so; with
// neither there is no bar and the reason is logged once. The bar: green under 80%, yellow 80 to 90%, red from 90% (edges), hover = ONLY "x% Left" (or "$x Left"),
// drawn in Dev and PO, no new colour token, absent without a source.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderBudgetBar, renderCockpit, COCKPIT_CSS, type CockpitViewState } from '../cockpit/render.js';
import { buildQueue } from '../queue/states.js';
import { BudgetSourceService, PENDING_NOTE, barTone, barView, type BudgetSource, type BudgetSourceDeps } from './source.js';

const portalOk = { ok: true as const, budget: { limit: 150, consumed: 108.8, remaining: 41.2, resetAt: '2026-12-01', fetchedAt: 5 } };
const portalDown = { ok: false as const, reason: 'signed-out' as const, message: 'Not signed in to the developer portal.' };

function service(over: Partial<BudgetSourceDeps> = {}) {
  const logs: string[] = [];
  const s = new BudgetSourceService({ readPortal: async () => portalOk, own: () => ({ usedUsd: 12, capUsd: 30 }), logOnce: (l) => logs.push(l), ...over });
  return { s, logs };
}

test('the portal wins: its $ figures are the source, J.O.B.S\'s own metrics are not consulted for the bar', async () => {
  const { s } = service();
  const src = await s.refresh();
  assert.deepEqual(src, { kind: 'portal', limit: 150, used: 108.8, remaining: 41.2, resetAt: '2026-12-01', fetchedAt: 5 });
  assert.equal(barView(src)?.note, undefined);
});

test('the portal cannot be read: J.O.B.S\'s own monthly credits fill in for the Planner, but the bar is grey and shows no $ figure', async () => {
  const { s } = service({ readPortal: async () => portalDown });
  const src = await s.refresh();
  assert.deepEqual(src, { kind: 'estimated', limit: 30, used: 12, remaining: 18 });
  const v = barView(src, { problem: s.portalReason()! })!;
  assert.equal(v.tone, 'grey');
  assert.equal(v.pending, true);
  assert.equal(v.remaining, undefined);
  assert.equal(v.note, PENDING_NOTE['signed-out']);
  assert.match(s.portalProblem() ?? '', /Not signed in/);
  assert.equal(s.needsSignIn(), true);
  const html = renderBudgetBar(v);
  assert.ok(!/\$/.test(html), html);
  assert.match(html, /btrack tone-grey/);
  assert.match(html, /data-source="pending"/);
  assert.match(html, /Budget: not validated yet/);
});

test('the last real portal read is kept: a lapsed sign-in or a restart shows it with its age, never the estimate', async () => {
  let saved: BudgetSource | undefined;
  const store = { load: () => saved, save: (x: BudgetSource) => void (saved = x) };
  let ok = true;
  const { s } = service({ readPortal: async () => (ok ? portalOk : portalDown), lastPortal: store, now: () => Date.parse('2026-11-20') });
  await s.refresh();
  assert.equal(saved?.remaining, 41.2);
  ok = false;
  const kept = await s.refresh();
  assert.deepEqual(kept, { kind: 'portal', limit: 150, used: 108.8, remaining: 41.2, resetAt: '2026-12-01', fetchedAt: 5, stale: true });
  const v = barView(kept, { problem: 'signed-out', now: 5 + 3 * 3_600_000 })!;
  assert.equal(v.tone, 'green');
  assert.equal(v.remaining, '27% Left');
  assert.equal(v.note, 'Last read from the developer portal 3 h ago');
  // A restart: the kept read is on the bar before the first read answers.
  const again = service({ readPortal: async () => portalDown, lastPortal: store, now: () => Date.parse('2026-11-20') });
  assert.equal(again.s.get()?.stale, true);
  // Its period has reset since: its figures say nothing about now, so the bar is grey again.
  const later = service({ readPortal: async () => portalDown, lastPortal: store, now: () => Date.parse('2026-12-02') });
  assert.equal(later.s.get(), undefined);
  assert.equal((await later.s.refresh())?.kind, 'estimated');
});

test('no portal and no cap of its own: no source, and the reason is logged ONCE per reason', async () => {
  const { s, logs } = service({ readPortal: async () => portalDown, own: () => ({ usedUsd: 5, capUsd: undefined }) });
  assert.equal(await s.refresh(), undefined);
  assert.equal(await s.refresh(), undefined);
  assert.equal(await s.refresh(), undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /no budget bar: Not signed in/);
  assert.equal(barView(s.get()), undefined);
  assert.equal(barView(s.get(), { problem: 'signed-out' })?.tone, 'grey', 'a portal to sign in to: a grey bar to wait on');
  assert.equal(barView(s.get(), { problem: 'unconfigured' }), undefined, 'no portal set and no estimate: no bar');
});

test('a portal that comes back replaces the estimate, and a throwing read is a failure, not a crash', async () => {
  let ok = false;
  const { s } = service({ readPortal: async () => (ok ? portalOk : portalDown) });
  assert.equal((await s.refresh())?.kind, 'estimated');
  ok = true;
  assert.equal((await s.refresh())?.kind, 'portal');
  const boom = service({ readPortal: async () => { throw new Error('x'); } });
  assert.equal((await boom.s.refresh())?.kind, 'estimated');
});

test('the bar colours at their edges: 79.9 green, 80 yellow, 89.9 yellow, 90 red', () => {
  assert.equal(barTone(0), 'green');
  assert.equal(barTone(79.9), 'green');
  assert.equal(barTone(80), 'yellow');
  assert.equal(barTone(89.9), 'yellow');
  assert.equal(barTone(90), 'red');
  assert.equal(barTone(100), 'red');
  const at = (pct: number) => barView({ kind: 'portal', limit: 100, used: pct, remaining: 100 - pct })!.tone;
  assert.deepEqual([73, 85, 94].map(at), ['green', 'yellow', 'red']);
  assert.equal(at(79.9), 'green');
  assert.equal(at(80), 'yellow');
  assert.equal(at(90), 'red');
});

test('The hover says ONLY what is left, as a share by default or as money (no used-of-total, reset date, age or monthly spend)', () => {
  const html = renderBudgetBar(barView({ kind: 'portal', limit: 150, used: 108.8, remaining: 41.2, resetAt: '2026-12-01', fetchedAt: 1 }));
  const tip = /<div class="btip"[^>]*>(.*?)<\/div>/.exec(html)![1]!;
  assert.equal(tip.replace(/<[^>]+>/g, ''), '27% Left', 'a share of the budget by default');
  const money = renderBudgetBar(barView({ kind: 'portal', limit: 150, used: 108.8, remaining: 41.2 }, { show: 'money' }));
  assert.equal(/<div class="btip"[^>]*>(.*?)<\/div>/.exec(money)![1]!.replace(/<[^>]+>/g, ''), '$41.20 Left', 'jobs.budget.show money');
  assert.equal(barView({ kind: 'portal', limit: 1000, used: 995, remaining: 5 })!.remaining, '0.5% Left', 'under 10%: one decimal');
  assert.ok(!/2026-12-01|used of|min ago|this month/i.test(html), html);
  assert.match(html, /btrack tone-green/, 'a 73% bar is green');
  assert.match(html, /aria-label="Budget 73% used\. 27% Left"/, 'the spoken label says the same and nothing more');
});

test('the bar is a thin track at the bottom: the fill is the used share, the tone class carries the colour, and a grey bar shows no figure', () => {
  const html = renderBudgetBar(barView({ kind: 'portal', limit: 150, used: 126, remaining: 24 }));
  assert.match(html, /<footer class="budget"[^>]*data-source="portal"[^>]*style="--bp: 84%"/);
  assert.match(html, /<div class="btrack tone-yellow"[^>]*><i style="width: 84%"><\/i><\/div>/);
  const est = renderBudgetBar(barView({ kind: 'estimated', limit: 30, used: 12, remaining: 18 }, { problem: 'unreachable' }));
  assert.match(est, /data-source="pending"/);
  assert.match(est, /<p class="bt2">The developer portal could not be reached<\/p>/);
  assert.ok(!/\$18/.test(est));
  assert.equal(renderBudgetBar(undefined), '', 'no source: no bar');
});

test('the hover is placed by the page script inside the window, not by a CSS offset that can go off the left edge', () => {
  assert.ok(!/\.btip \{[^}]*calc\(min\(var\(--bp\)/.test(COCKPIT_CSS));
  assert.match(COCKPIT_CSS, /\.btip \{[^}]*max-width: calc\(100vw - 16px\)/);
  const queue = buildQueue({ now: 1, me: { github: 'a', jira: 'a' } });
  const html = renderCockpit({ queue, filter: 'all', query: '', showIgnored: false, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2.4.3' }, now: 1 });
  assert.match(html, /function placeBudgetTip\(\)/);
  assert.match(html, /Math\.max\(8, Math\.min\(W - w - 8,/);
});

test('the bar uses the existing tone tokens only: no new colour is defined for it', () => {
  const rules = COCKPIT_CSS.split('\n').filter((l) => /\.budget|\.btrack|\.btip|\.bt1|\.bt2/.test(l)).join('\n');
  assert.ok(rules.length > 0);
  assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i.test(rules), 'only var(--...) colours');
  assert.ok(!/--[a-z-]*(budget|bar)[a-z-]*\s*:/i.test(COCKPIT_CSS), 'no new custom property');
});

test('the cockpit draws the bar in Dev and in PO, and not at all without a budget', () => {
  const queue = buildQueue({ now: 1, me: { github: 'a', jira: 'a' } });
  const base = (top: CockpitViewState['top'], extra: Partial<CockpitViewState> = {}): CockpitViewState => ({ queue, filter: 'all', query: '', showIgnored: false, top, now: 1, ...extra });
  const budget = barView({ kind: 'portal', limit: 150, used: 108.8, remaining: 41.2 })!;
  for (const mode of ['dev', 'po'] as const) {
    const top = { mode, sidecar: 'up' as const, autonomous: false, unread: 0, version: '2.4.0' };
    const withBar = renderCockpit(base(top, { budget, ...(mode === 'po' ? { po: { queue: '<p>po queue</p>', focus: '<p>po focus</p>' } } : {}) }));
    assert.match(withBar, /<div id="budgethost"><footer class="budget"/, mode);
    assert.match(withBar, /<p class="bt1"><span class="mono">27% Left<\/span>/, mode);
    const without = renderCockpit(base(top, mode === 'po' ? { po: { queue: '<p>q</p>', focus: '<p>f</p>' } } : {}));
    assert.match(without, /<div id="budgethost"><\/div>/, mode);
    assert.ok(!without.includes('<footer class="budget"'), mode);
  }
});

test('the page patch carries the bar: a view message with `budget` swaps #budgethost', () => {
  const queue = buildQueue({ now: 1, me: { github: 'a', jira: 'a' } });
  const html = renderCockpit({ queue, filter: 'all', query: '', showIgnored: false, top: { sidecar: 'up', autonomous: false, unread: 0, version: '2.4.0' }, now: 1 });
  assert.match(html, /if \(m\.budget !== undefined\) \{ \$\('#budgethost'\)\.innerHTML = m\.budget; placeBudgetTip\(\); \}/);
});
