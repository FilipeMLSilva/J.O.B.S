// Close as done / Close as duplicate of... are back on the WATCHED board's card menu (a redesign had dropped them).
// The spec is the old Board's menu (po/board/render.ts renderMenu, view.ts close) and the E2E triage entry R1: both items on the card menu, last; off with the guard's
// own sentence when the ticket is in flight; the write asks first, on the one consent card; the duplicate does the Jira way (comment, Duplicate resolution, Duplicate link).

import '../../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderCockpit } from '../../cockpit/render.js';
import { FakeJira } from '../../jira/fakeJira.js';
import { JiraPoWriter } from '../actions/jiraWriter.js';
import { memento, poRig } from '../actions/fakes.js';
import { PoActionRegistry } from '../actions/registry.js';
import type { PoCloseGuardPort } from '../actions/types.js';
import { makeCloseGuard } from '../board/guard.js';
import { BoardPrefs } from '../board/prefs.js';
import { demoWatch } from '../boards/demo.js';
import { demoSurface, DEMO_NOW } from './demo.js';
import type { PoSurfacePorts } from './surface.js';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const script = (): string => renderCockpit({ queue: { items: [], ignoredCount: { prs: 0, tickets: 0 }, needsYou: 0, counts: { 'needs-you': 0, running: 0, watching: 0, backlog: 0 }, ignoreErrors: [] }, filter: 'all', query: '', showIgnored: false, top: { mode: 'po', sidecar: 'up', autonomous: false, unread: 0, version: '2.5.5' }, now: DEMO_NOW, unread: {} } as never);

/** The watched SHOP board with the Board's own ports (the close needs its registry, the guard, the consent and the question for the original). */
function rigWatch(o: { guard?: PoCloseGuardPort; yes?: boolean; original?: string | undefined; writer?: JiraPoWriter; queued?: string[]; hold?: Promise<boolean> } = {}) {
  const rig = poRig();
  const guard: PoCloseGuardPort = o.guard ?? { check: async () => ({ ok: true }) };
  (rig.ports as { guard?: PoCloseGuardPort }).guard = guard;
  const registry = o.writer ? new PoActionRegistry({ ...rig.ports, writer: o.writer }) : rig.registry;
  const asked: string[] = [];
  const questions: string[] = [];
  const answer = { yes: o.yes ?? true, original: 'original' in o ? o.original : ('SHOP-12' as string | undefined) };
  const confirm = async (t: string): Promise<boolean> => (asked.push(t), o.hold ? o.hold : answer.yes);
  const board: NonNullable<PoSurfacePorts['board']> = {
    jira: { search: async () => ({ startAt: 0, maxResults: 0, total: 0, issues: [] }), fields: async () => [] },
    lifecycle: () => rig.lifecycle,
    projects: () => [{ key: 'SHOP', name: 'checkout' }],
    drafts: () => [],
    registry,
    confirm,
    choose: async () => undefined,
    ask: async (q) => (questions.push(q), answer.original),
    guard,
    ...(o.queued ? { pacer: { queued: () => o.queued! } } : {}),
    prefs: new BoardPrefs(memento()),
    now: () => DEMO_NOW,
  };
  const d = demoSurface({ watch: demoWatch(DEMO_NOW), board, registry, confirm });
  return { d, rig, asked, questions, answer };
}
const closeAct = (r: ReturnType<typeof rigWatch>, key: string, data: 'close-done' | 'close-dup') => r.d.surface.handle({ act: 'po-watch', data, id: key });

test('R1: the watched board\'s card menu lists Close as done and Close as duplicate of..., after the lifecycle and flag groups, as items that post close-done / close-dup', () => {
  const s = script();
  const at = (t: string): number => s.indexOf(t);
  for (const t of ["'close-done', 'Close as done'", "'close-dup', 'Close as duplicate of...'"]) assert.ok(at(t) > 0, t);
  assert.ok(at("'close-done', 'Close as done'") < at("'close-dup', 'Close as duplicate of...'"), 'done first, then duplicate (the old board\'s order)');
  assert.ok(at('<p class="wm-cap">Flag</p>') < at('<p class="wm-cap">Close</p>'), 'the Close group is the last group of the menu');
  assert.match(s, /if \(w === 'card' \|\| w === 'jira-card'\) post\(\{ type: 'act', act: 'po-watch', data: w, id: ids\[0\] \}\);\s*else post\(\{ type: 'act', act: 'po-watch', data: w, id: ids\[0\], ids \}\);/, 'a chosen item posts its data to po-watch');
  assert.match(s, /const closeItem = [^\n]*\(why \? ' disabled aria-disabled="true"/, 'disabled when the card says work is in flight');
  assert.match(s, /if \(single\) \{\s*const closeItem/, 'on one card only (not on a selection or a column)');
});

test('R1: a card whose ticket is in flight carries the guard\'s own sentence for the menu to show under both items; a free ticket carries none', async () => {
  const r = rigWatch();
  await r.d.surface.handle({ act: 'po-watch', data: 'open', id: '1' });
  await tick();
  const html = r.d.surface.focusHtml();
  const tag = (key: string): string => new RegExp(`<div class="bcard[^>]*data-card="${key}"[^>]*>`).exec(html)?.[0] ?? '';
  assert.match(tag('SHOP-47'), /data-inflight="Work is in flight: it is In Progress\. It cannot be closed while someone is on it\."/);
  assert.match(tag('SHOP-33'), /data-inflight="Work is in flight: it is In Review\./);
  assert.doesNotMatch(tag('SHOP-41'), /data-inflight/, 'Selected for Development: nobody is on it');
  assert.doesNotMatch(tag('SHOP-70'), /data-inflight/);
});

test('R1: Close as done asks first on the consent card; no yes, no write; the yes writes once', async () => {
  const no = rigWatch({ yes: false });
  await closeAct(no, 'SHOP-41', 'close-done');
  assert.equal(no.asked.length, 1);
  assert.match(no.asked[0]!, /SHOP-41/);
  assert.equal(no.rig.writes.length, 0, 'the person said no: nothing was written');
  const yes = rigWatch();
  await closeAct(yes, 'SHOP-41', 'close-done');
  assert.equal(yes.asked.length, 1, 'asked once, before the write');
  assert.deepEqual(yes.rig.writes.map((w) => w.op), [{ kind: 'close', key: 'SHOP-41', how: 'done' }]);
});

test('R1: Close as duplicate of... asks which ticket, then names all three steps on the consent card; no original or no yes writes nothing; a malformed key is refused', async () => {
  const none = rigWatch({ original: undefined });
  await closeAct(none, 'SHOP-41', 'close-dup');
  assert.deepEqual(none.asked, []);
  assert.equal(none.rig.writes.length, 0);
  const bad = rigWatch({ original: 'not a key' });
  await closeAct(bad, 'SHOP-41', 'close-dup');
  assert.deepEqual(bad.asked, []);
  assert.equal(bad.rig.writes.length, 0);
  const no = rigWatch({ yes: false });
  await closeAct(no, 'SHOP-41', 'close-dup');
  assert.match(no.questions[0]!, /Which ticket does SHOP-41 duplicate/);
  assert.match(no.asked[0]!, /comment naming SHOP-12.*Duplicate resolution.*linked to SHOP-12 as a duplicate/s, 'the card names the three steps');
  assert.equal(no.rig.writes.length, 0);
  const yes = rigWatch();
  await closeAct(yes, 'SHOP-41', 'close-dup');
  assert.deepEqual(yes.rig.writes.map((w) => w.op), [{ kind: 'close', key: 'SHOP-41', how: 'duplicate', duplicateOf: 'SHOP-12' }]);
});

test('R1: a ticket in flight is refused with the guard\'s reason before any card is shown: nothing asked, nothing written, the reason is the page\'s message', async () => {
  const jira = { issue: async () => ({ key: 'SHOP-47', fields: { status: { name: 'In Progress' } } }) };
  const r = rigWatch({ guard: makeCloseGuard({ jira }) });
  await r.d.surface.handle({ act: 'po-watch', data: 'open', id: '1' });
  for (const data of ['close-done', 'close-dup'] as const) await closeAct(r, 'SHOP-47', data);
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.questions, []);
  assert.equal(r.rig.writes.length, 0);
  await tick();
  assert.match(r.d.surface.focusHtml(), /Work is in flight: it is In Progress\. It cannot be closed while someone is on it\./);
});

test('R1: the duplicate path writes the Jira way through the one writer: the comment naming the original, the close with the Duplicate resolution, the Duplicate link', async () => {
  const jira = new FakeJira({ transitions: { default: [{ id: '31', name: 'Done', to: 'Done' }] } });
  const r = rigWatch({ writer: new JiraPoWriter({ jira, runId: () => 'run-1' }) });
  await r.d.surface.handle({ act: 'po-watch', data: 'open', id: '1' });
  await closeAct(r, 'SHOP-41', 'close-dup');
  assert.equal(r.asked.length, 1, 'one consent card, before the writes');
  const t = jira.of('transition')[0]!.args as { comment?: string; resolution?: string };
  assert.equal(t.comment, 'Closed as a duplicate of SHOP-12.');
  assert.equal(t.resolution, 'Duplicate');
  assert.deepEqual(jira.of('linkIssues').map((c) => [c.args['from'], c.args['to'], c.args['type']]), [['SHOP-41', 'SHOP-12', 'Duplicate']]);
});

test('C-01: Close as done / duplicate refuses, in words, while the ticket is queued in a mass Jira action: nothing asked, nothing written', async () => {
  const r = rigWatch({ queued: ['SHOP-41'] });
  await closeAct(r, 'SHOP-41', 'close-done');
  await closeAct(r, 'SHOP-41', 'close-dup');
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.questions, []);
  assert.equal(r.rig.writes.length, 0);
  assert.match(r.d.surface.focusHtml(), /SHOP-41 is queued in a mass Jira action/);
  const other = rigWatch({ queued: ['SHOP-70'] });
  await closeAct(other, 'SHOP-41', 'close-done');
  assert.equal(other.rig.writes.length, 1, 'a ticket that is not queued closes as before');
});

test('C-02: a second click on the same Close before the first consent card is answered opens no second card and writes once', async () => {
  let yes!: (v: boolean) => void;
  const hold = new Promise<boolean>((res) => (yes = res));
  const r = rigWatch({ hold });
  const first = closeAct(r, 'SHOP-41', 'close-done');
  await tick();
  await closeAct(r, 'SHOP-41', 'close-done');
  assert.equal(r.asked.length, 1, 'one consent card');
  yes(true);
  await first;
  assert.equal(r.rig.writes.length, 1, 'one write');
  await closeAct(r, 'SHOP-41', 'close-done');
  assert.equal(r.asked.length, 2, 'once answered, a new close asks again');
});
