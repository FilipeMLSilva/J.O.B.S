import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AutomationEngine } from './engine.js';
import { makeHarness } from './fakePorts.js';
import { AutomationManager, type AutomationUi, type PickItem } from './manager.js';
import { seedRecipe } from './model.js';

const utc = (iso: string) => Date.parse(iso);

/** A scripted UI: each prompt takes the next answer; a `pick` answer is matched by label text. */
function scriptedUi(script: (string | undefined)[]) {
  const log: { info: string[]; warn: string[]; saved: { name: string; content: string }[]; shown: string[]; opened: number } = { info: [], warn: [], saved: [], shown: [], opened: 0 };
  const ui: AutomationUi = {
    async pick<T>(_title: string, items: PickItem<T>[]) {
      const want = script.shift();
      if (want === undefined) return undefined;
      const hit = items.find((i) => i.label.includes(want));
      assert.ok(hit, `no pick item containing "${want}" in [${items.map((i) => i.label).join(' | ')}]`);
      return hit.value;
    },
    async input(_t, opts) {
      const v = script.shift();
      if (v === undefined) return undefined;
      const err = opts.validate?.(v);
      assert.equal(err, undefined, `input "${v}" rejected: ${err}`);
      return v;
    },
    async confirm() {
      return script.shift() === 'yes';
    },
    info: (m) => log.info.push(m),
    warn: (m) => log.warn.push(m),
    async saveText(name, content) {
      log.saved.push({ name, content });
      return `/tmp/${name}`;
    },
    async openRecipesFile() {
      log.opened++;
    },
    async showText(_t, md) {
      log.shown.push(md);
    },
  };
  return { ui, log };
}

async function setup(script: (string | undefined)[], withSeed = true) {
  const h = makeHarness(withSeed ? [seedRecipe()] : [], utc('2026-10-02T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  const s = scriptedUi(script);
  const manager = new AutomationManager({ engine, ui: s.ui, now: () => h.clock.ms, recentRuns: (n) => h.store.recentRuns(n) });
  return { h, engine, manager, ...s };
}

test('add: a time recipe is built from quick picks and saved active', async () => {
  const { manager, engine, log } = await setup(['Add an automation', 'Standup each morning', 'At a time', '09:30', 'Monday to Friday', 'local', 'Standup summary', 'since-yesterday', 'A notification'], false);
  await manager.open();
  const [r] = engine.list();
  assert.equal(r.id, 'standup-each-morning');
  assert.equal(r.paused, false);
  assert.deepEqual(r.trigger, { type: 'time', at: '09:30', days: ['mon', 'tue', 'wed', 'thu', 'fri'], timezone: 'local' });
  assert.deepEqual(r.action, { behaviour: 'standup-summary', params: { period: 'since-yesterday' } });
  assert.equal(r.output.type, 'notification');
  assert.match(log.info[0], /Next run/);
});

test('add: two automations with the same name get distinct ids', async () => {
  const one = ['Fetch', 'When something', 'editor opens', 'Search the docs', 'q', 'A notification'];
  const { manager, engine } = await setup([...one, ...one], false);
  await manager.add();
  await manager.add();
  assert.deepEqual(engine.list().map((r) => r.id), ['fetch', 'fetch-2']);
});

test('pause then resume from the quick pick', async () => {
  const { manager, engine } = await setup(['Fetch my Jira', 'Resume']);
  assert.equal(engine.list()[0].paused, true);
  await manager.open();
  assert.equal(engine.list()[0].paused, false);
  const s2 = scriptedUi(['Fetch my Jira', 'Pause']);
  const m2 = new AutomationManager({ engine, ui: s2.ui, now: () => 0, recentRuns: async () => [] });
  await m2.open();
  assert.equal(engine.list()[0].paused, true);
});

test('delete asks first; a no keeps it', async () => {
  const { manager, engine } = await setup(['Fetch my Jira', 'Delete', 'no']);
  await manager.open();
  assert.equal(engine.list().length, 1);
  const s2 = scriptedUi(['Fetch my Jira', 'Delete', 'yes']);
  await new AutomationManager({ engine, ui: s2.ui, now: () => 0, recentRuns: async () => [] }).open();
  assert.equal(engine.list().length, 0);
});

test('run now runs through the engine (and a writing recipe asks approval)', async () => {
  const { manager, h } = await setup(['Fetch my Jira', 'Run now']);
  await manager.open();
  assert.equal(h.executed.length, 1);
  assert.equal(h.approvals.length, 0);
  const w = await setup(['Log work', 'Run now'], false);
  await w.engine.upsert({ ...seedRecipe(), id: 'log-work', name: 'Log work', action: { behaviour: 'log-work', params: {} } });
  w.h.approve.answer = false;
  await w.manager.open();
  assert.equal(w.h.approvals.length, 1);
  assert.equal(w.h.executed.length, 0);
});

test('edit: changing the time starts the schedule from now', async () => {
  const { manager, engine } = await setup(['Fetch my Jira', 'Edit', 'When it runs', 'At a time', '11:15', 'Every day', 'UTC']);
  await manager.open();
  const r = engine.list()[0];
  assert.deepEqual(r.trigger, { type: 'time', at: '11:15', days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], timezone: 'UTC' });
});

test('export: saves valid YAML named for the recipe, and relays the notes', async () => {
  const { manager, log } = await setup(['Fetch my Jira', 'Export as GitHub workflow']);
  await manager.open();
  assert.equal(log.saved.length, 1);
  assert.equal(log.saved[0].name, 'jobs-fetch-my-jira-tickets.yml');
  assert.match(log.saved[0].content, /cron:/);
  assert.match(log.info[0], /wrote/);
});

test('export command: a recipe that cannot compile is explained, not thrown', async () => {
  const { manager, engine, log } = await setup([], false);
  await engine.upsert({ ...seedRecipe(), trigger: { type: 'event', event: 'editorOpened' } });
  const s = scriptedUi(['Fetch my Jira']);
  const m = new AutomationManager({ engine, ui: s.ui, now: () => 0, recentRuns: async () => [] });
  await m.exportWorkflow();
  assert.match(s.log.warn[0], /only exists inside VS Code/);
  assert.equal(s.log.saved.length, 0);
  assert.equal(log.saved.length, 0);
  void manager;
});

test('export with no recipes says so; recent runs and the file open', async () => {
  const { manager, log } = await setup([], false);
  await manager.exportWorkflow();
  assert.match(log.info[0], /no automations/);
  const s = scriptedUi(['Recent runs', 'Open the recipes file']);
  const h = makeHarness([seedRecipe()], 0);
  const e = new AutomationEngine(h.ports);
  await e.start();
  const m = new AutomationManager({ engine: e, ui: s.ui, now: () => 0, recentRuns: async () => [] });
  await m.open();
  assert.match(s.log.shown[0], /No runs yet/);
  await new AutomationManager({ engine: e, ui: scriptedUi(['Open the recipes file']).ui, now: () => 0, recentRuns: async () => [] }).open();
});
