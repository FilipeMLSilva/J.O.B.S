// Chat first. The set in focus (read-only, inside the PO projects), staging (nothing written, one entry per ticket and action), and Apply (the person's
// click is the yes for exactly the staged text; one write at a time, a pause between, Jira's Retry-After honoured on a 429, failures stay staged).

import '../../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { poRig } from '../actions/fakes.js';
import { PendingHub, scopedJql, stageOf } from './hub.js';
import { renderSet, renderTray, withTray } from './render.js';

const issue = (key: string, labels: string[] = [], status = 'To Do') => ({ key, fields: { summary: `Title of ${key}`, status: { name: status }, labels, issuetype: { name: 'Story' } } });

test('scopedJql keeps the search inside the PO projects and its ORDER BY at the end; no project, no search', () => {
  assert.equal(scopedJql('issuetype = Story ORDER BY created ASC', ['shop', 'BILL']), 'project in (SHOP, BILL) AND (issuetype = Story) ORDER BY created ASC');
  assert.equal(scopedJql('', ['SHOP']), 'project in (SHOP) ORDER BY updated DESC');
  assert.equal(scopedJql('x', []), undefined);
  const c = { mode: 'labels' as const, refineByDevs: 'refine-by-devs', poCheck: 'po-check', backlogReady: 'backlog-ready' };
  // Ready, PO check (only when its label is set), Refine by Devs (the tag wins), Refined; a board's Ready status is Ready
  assert.deepEqual([stageOf(['backlog-ready'], '', c), stageOf(['po-check'], '', c), stageOf(['refine-by-devs'], '', c), stageOf([], '', c)], ['Ready', 'PO check', 'Refine by Devs', 'Refined']);
  assert.equal(stageOf(['refine-by-devs', 'backlog-ready'], '', c), 'Refine by Devs');
  assert.equal(stageOf(['po-check'], '', { ...c, poCheck: '' }), 'Refined', 'no PO check label set: no PO check stage');
  assert.equal(stageOf([], 'Prioritized', { ...c, readyStatuses: ['prioritized'] }), 'Ready');
});

test('the chat shows a set (the focusSet action), stages one action for all of it (nothing written), skipping the ones already there', async () => {
  const rig = poRig();
  rig.setIssues.push(issue('SHOP-1'), issue('SHOP-2', ['po-check']), issue('SHOP-3', ['backlog-ready']));
  const shown = await rig.registry.invoke('focusSet', { title: 'Stories in the backlog', jql: 'issuetype = Story' }, { origin: 'tool' });
  assert.ok(shown.ok, shown.message);
  assert.match(shown.message, /"Stories in the backlog" is in the panel: 3 tickets \(1 Refining, 1 Ready for PO check, 1 Backlog ready|"Stories in the backlog" is in the panel: 3 tickets/);
  const staged = await rig.registry.invoke('stageForSet', { action: 'markBacklogReady' }, { origin: 'tool' });
  assert.ok(staged.ok, staged.message);
  assert.match(staged.message, /^Staged 2 changes \(markBacklogReady\); nothing is written to Jira yet\. 2 changes wait in Pending changes/);
  assert.match(staged.message, /Skipped 1, already there/);
  assert.equal(rig.writes.length, 0, 'staging writes nothing');
  assert.deepEqual(rig.pending.list().map((c) => c.key), ['SHOP-1', 'SHOP-2']);
  // staging the same ticket again replaces it, never doubles it
  await rig.registry.invoke('stageForSet', { action: 'markBacklogReady', keys: ['shop-1'] }, { origin: 'tool' });
  assert.equal(rig.pending.list().length, 2);
  const read = await rig.registry.invoke('pendingChanges', {}, { origin: 'tool' });
  assert.match(read.message, /^2 changes staged, waiting for the person to apply:\n- Mark SHOP-1 as Ready for development/, 'Mark as Ready');
});

test('Apply sends each staged change once, as the person\'s click for its exact text, with a pause between; a 429 waits Jira\'s Retry-After; a refusal stays staged', async () => {
  const rig = poRig();
  const slept: number[] = [];
  const hub = new PendingHub({ registry: () => rig.registry, projects: () => ['SHOP'], lifecycle: () => rig.lifecycle, now: () => 5, sleep: async (ms) => void slept.push(ms) });
  for (const k of ['SHOP-1', 'SHOP-2', 'SHOP-3']) assert.ok(hub.stage('markBacklogReady', { key: k }).ok);
  assert.equal(hub.stage('focus', { key: 'SHOP-1' }).ok, false, 'only a Jira write is staged');
  let calls = 0;
  const orig = rig.ports.writer.apply;
  rig.ports.writer.apply = async (op, c) => {
    calls++;
    if (calls === 2) return { kind: 'failed', message: "HTTP 429: Jira's rate limit (retry after 20 s)" };
    if (op.kind === 'lifecycle' && op.key === 'SHOP-3') return { kind: 'refused', reason: 'you may not edit SHOP-3' };
    return orig(op, c);
  };
  const said = await hub.apply();
  assert.equal(said, '2 written to Jira; 1 not written and still staged (SHOP-3: you may not edit SHOP-3).');
  assert.deepEqual(slept, [400, 20_000, 800], 'a pause, Jira\'s 20 s, then a slower pause');
  assert.deepEqual(hub.list().map((c) => c.key), ['SHOP-3']);
  assert.ok(rig.writes.every((w) => w.consent.via === 'panel-click'), 'the click on Apply is the consent');
});

test('the tray and the set view: Apply all and Discard, the progress, the staged chip on a row; the tray goes inside the focus wrapper', () => {
  const rig = poRig();
  const hub = new PendingHub({ registry: () => rig.registry, projects: () => ['SHOP'], lifecycle: () => rig.lifecycle, now: () => 5 });
  hub.stage('tagRefineByDevs', { key: 'SHOP-1' });
  const tray = renderTray(hub.list(), undefined, undefined);
  assert.match(tray, /data-act="po-pending" data-data="apply"[^>]*>Apply it</);
  assert.match(tray, /data-data="discard"[^>]*>Discard all</);
  assert.match(tray, /Flag SHOP-1 for the developers to refine/);
  assert.match(renderTray([], { total: 3, done: 1, failed: 0, line: 'Sending 2 of 3: SHOP-2.' }, undefined), /Sending 2 of 3: SHOP-2\. 1 written\./);
  assert.equal(renderTray([], undefined, undefined), '');
  assert.match(withTray('<div class="focus" data-view="x"><p>body</p></div>', '<section>T</section>'), /^<div class="focus" data-view="x"><section>T<\/section><p>body/);
  const set = renderSet({ title: 'Backlog', jql: 'project in (SHOP)', total: 2, truncated: false, at: 1, rows: [{ key: 'SHOP-1', title: 'A', status: 'To Do', labels: [], stage: 'Refine by Devs' }, { key: 'SHOP-2', title: 'B', status: 'To Do', labels: [], stage: 'Ready' }] }, new Set(['SHOP-1']), false);
  assert.match(set, /data-view="set"/);
  assert.match(set, /data-data="stage:markBacklogReady"[^>]*>Mark as Ready</, 'Mark as Ready');
  assert.match(set, /SHOP-1[\s\S]*?<span class="pill tone-blue">Staged<\/span>/);
});

test('With the window\'s pacer, Apply marks every staged ticket queued, then each write takes its turn there', async () => {
  const { JiraPacer } = await import('../../jira/pacer.js');
  const rig = poRig();
  let t = 0;
  const pace = new JiraPacer({ gapMs: () => 10_000, now: () => t, sleep: async (ms) => void (t += ms) });
  const queuedSeen: string[][] = [];
  pace.onChange(() => queuedSeen.push(pace.queued()));
  const sent: [string, number][] = [];
  const run = pace.run.bind(pace);
  pace.run = (key, fn) => run(key, () => (sent.push([key, t]), fn()));
  const hub = new PendingHub({ registry: () => rig.registry, projects: () => ['SHOP'], lifecycle: () => rig.lifecycle, now: () => 5, sleep: async () => undefined, pace });
  for (const k of ['SHOP-1', 'SHOP-2', 'SHOP-3']) assert.ok(hub.stage('markBacklogReady', { key: k }).ok);
  await hub.apply();
  assert.deepEqual(queuedSeen[0], ['SHOP-1', 'SHOP-2', 'SHOP-3'], 'all three queued from the start');
  assert.deepEqual(sent, [['SHOP-1', 0], ['SHOP-2', 10_000], ['SHOP-3', 20_000]], 'one every 10 s');
  assert.equal(rig.writes.length >= 3, true, 'each written');
  assert.deepEqual(pace.queued(), []);
});
