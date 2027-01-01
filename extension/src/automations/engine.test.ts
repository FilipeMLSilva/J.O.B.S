import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS } from './actions.js';
import { AutomationEngine, TICK_MS } from './engine.js';
import { makeHarness, type Harness } from './fakePorts.js';
import { ALL_DAYS, WEEKDAYS, seedRecipe, type Recipe } from './model.js';

const utc = (iso: string) => Date.parse(iso);

function fetchRecipe(over: Partial<Recipe> = {}): Recipe {
  return {
    id: 'fetch',
    name: 'Fetch my Jira tickets',
    paused: false,
    trigger: { type: 'time', at: '10:00', days: [...ALL_DAYS], timezone: 'UTC' },
    action: { behaviour: 'fetch-jira-tickets', params: {} },
    output: { type: 'inbox' },
    ...over,
  };
}

async function advance(engine: AutomationEngine, h: Harness, toMs: number): Promise<void> {
  while (h.clock.ms < toMs) {
    h.clock.ms = Math.min(toMs, h.clock.ms + TICK_MS);
    await engine.tick();
  }
}

// --- M1: schedule and catch-up ---------------------------------------------------

test('"fetch Jira tickets 10:00 daily" fires exactly once per day over a week of 30-second ticks', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await advance(engine, h, utc('2026-10-08T08:00:00Z'));
  assert.equal(h.executed.length, 7);
  assert.equal(h.store.runs.filter((r) => r.status === 'ok').length, 7);
  assert.ok(h.store.runs.every((r) => r.reason === 'schedule'), 'none of them is a catch-up');
  assert.equal(h.notices.filter((n) => n.message.includes('while VS Code was not running')).length, 0);
});

test('a second tick in the same minute never runs it twice', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T09:59:30Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  h.clock.ms = utc('2026-10-01T10:00:05Z');
  await Promise.all([engine.tick(), engine.tick(), engine.tick()]);
  await engine.tick();
  assert.equal(h.executed.length, 1);
});

test('a run missed while VS Code was closed catches up once on open, with a visible notice', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const first = new AutomationEngine(h.ports);
  await first.start();
  first.stop();
  // VS Code is closed over 10:00; it opens again at 13:20.
  h.clock.ms = utc('2026-10-01T13:20:00Z');
  const second = new AutomationEngine(h.ports);
  await second.start();
  assert.equal(h.executed.length, 1);
  assert.equal(h.store.runs[0].reason, 'catch-up');
  const notice = h.notices.find((n) => n.message.includes('while VS Code was not running'));
  assert.ok(notice, 'a notice says it was a catch-up');
  assert.equal(notice!.level, 'info');
  // More ticks, still the same day: nothing more.
  await advance(second, h, utc('2026-10-01T23:00:00Z'));
  assert.equal(h.executed.length, 1);
});

test('three days closed: exactly one catch-up run, and the notice says the others were skipped', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const first = new AutomationEngine(h.ports);
  await first.start();
  first.stop();
  h.clock.ms = utc('2026-10-04T11:00:00Z');
  const second = new AutomationEngine(h.ports);
  await second.start();
  assert.equal(h.executed.length, 1);
  const notice = h.notices.find((n) => n.message.includes('earlier missed run(s) were skipped'));
  assert.ok(notice);
  assert.match(notice!.message, /3 earlier missed run/);
  // Reopening again straight away does not run it again.
  second.stop();
  const third = new AutomationEngine(h.ports);
  await third.start();
  assert.equal(h.executed.length, 1);
});

test('a brand-new recipe does not catch up on slots from before it existed', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T12:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  assert.equal(h.executed.length, 0);
  assert.equal(h.notices.length, 0);
});

test('a paused recipe never fires, and resuming does not make up the paused days', async () => {
  const h = makeHarness([fetchRecipe({ paused: true })], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await advance(engine, h, utc('2026-10-04T12:00:00Z'));
  assert.equal(h.executed.length, 0);
  assert.equal(h.notices.length, 0);
  await engine.setPaused('fetch', false);
  await engine.tick();
  assert.equal(h.executed.length, 0, 'resuming is not a catch-up of the paused days');
  await advance(engine, h, utc('2026-10-05T10:01:00Z'));
  assert.equal(h.executed.length, 1, 'it runs on the next real slot');
});

test('a paused recipe is not caught up on open either', async () => {
  const h = makeHarness([fetchRecipe({ paused: true })], utc('2026-10-01T08:00:00Z'));
  const first = new AutomationEngine(h.ports);
  await first.start();
  first.stop();
  h.clock.ms = utc('2026-10-03T12:00:00Z');
  await new AutomationEngine(h.ports).start();
  assert.equal(h.executed.length, 0);
});

test('the seeded example is paused and never fires', async () => {
  const seed = seedRecipe();
  assert.equal(seed.paused, true);
  assert.deepEqual(seed.trigger, { type: 'time', at: '10:00', days: [...WEEKDAYS], timezone: 'local' });
  const h = makeHarness([seed], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await advance(engine, h, utc('2026-10-09T08:00:00Z'));
  assert.equal(h.executed.length, 0);
});

test('weekdays only: Saturday and Sunday are skipped', async () => {
  const h = makeHarness([fetchRecipe({ trigger: { type: 'time', at: '10:00', days: [...WEEKDAYS], timezone: 'UTC' } })], utc('2026-10-02T08:00:00Z')); // Friday
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await advance(engine, h, utc('2026-10-06T08:00:00Z')); // through Monday
  assert.equal(h.executed.length, 2); // Fri + Mon
});

test('editing the schedule starts it from now: no stale slot fires', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  h.clock.ms = utc('2026-10-01T15:00:00Z');
  const r = fetchRecipe({ trigger: { type: 'time', at: '09:00', days: [...ALL_DAYS], timezone: 'UTC' } });
  await engine.upsert(r);
  await engine.tick();
  assert.equal(h.executed.length, 0);
});

test('a hand edit of the file is picked up on the next tick; a broken file keeps the last good recipes and says so once', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  h.store.rawText = '{ not json';
  await engine.tick();
  await engine.tick();
  assert.equal(engine.list().length, 1, 'the last good recipes stay');
  assert.equal(h.notices.filter((n) => n.message.includes('recipes file has problems')).length, 1);
  assert.equal(h.incidents.filter((i) => i.kind === 'recipe_unreadable').length, 1);
});

test('events: editor opened fires once per session, PR opened once per PR, paused never', async () => {
  const open = fetchRecipe({ id: 'open', trigger: { type: 'event', event: 'editorOpened' } });
  const pr = fetchRecipe({ id: 'pr', trigger: { type: 'event', event: 'prOpened' } });
  const paused = fetchRecipe({ id: 'pz', paused: true, trigger: { type: 'event', event: 'prOpened' } });
  const h = makeHarness([open, pr, paused], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  assert.equal(h.store.runs.filter((r) => r.recipeId === 'open').length, 1);
  await engine.onEvent('editorOpened', 'session');
  assert.equal(h.store.runs.filter((r) => r.recipeId === 'open').length, 1);
  await engine.onEvent('prOpened', 'acme/app#7');
  await engine.onEvent('prOpened', 'acme/app#7');
  await engine.onEvent('prOpened', 'acme/app#8');
  assert.equal(h.store.runs.filter((r) => r.recipeId === 'pr').length, 2);
  assert.equal(h.store.runs.filter((r) => r.recipeId === 'pz').length, 0);
});

test('every run is traced from start to end', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  const rec = await engine.runNow('fetch');
  const steps = h.store.traces.filter((t) => t.runId === rec!.runId).map((t) => t.step);
  assert.deepEqual(steps, ['start', 'guard', 'action', 'output', 'end:ok']);
});

// --- M2: approval gating and safety -----------------------------------------------

const WRITERS = ACTIONS.filter((a) => a.writes);
const READERS = ACTIONS.filter((a) => !a.writes);

test('the catalog marks every writing behaviour, and there are some', () => {
  assert.deepEqual(
    WRITERS.map((a) => a.id).sort(),
    ['jira-write', 'log-work', 'post-review', 'run-ticket'],
  );
  assert.ok(READERS.length >= 7);
});

for (const action of WRITERS) {
  for (const how of ['manual', 'schedule', 'catch-up', 'event'] as const) {
    test(`0 writes without approval: ${action.id} via ${how} asks first and stops on a no`, async () => {
      const trigger: Recipe['trigger'] = how === 'event' ? { type: 'event', event: 'prOpened' } : { type: 'time', at: '10:00', days: [...ALL_DAYS], timezone: 'UTC' };
      const recipe = fetchRecipe({ trigger, action: { behaviour: action.id, params: {} } });
      const h = makeHarness([recipe], utc('2026-10-01T08:00:00Z'));
      h.approve.answer = false;
      const engine = new AutomationEngine(h.ports);
      await engine.start();
      if (how === 'manual') await engine.runNow('fetch');
      else if (how === 'schedule') await advance(engine, h, utc('2026-10-01T10:05:00Z'));
      else if (how === 'catch-up') {
        engine.stop();
        h.clock.ms = utc('2026-10-01T15:00:00Z');
        await new AutomationEngine(h.ports).start();
      } else await engine.onEvent('prOpened', 'acme/app#1');
      assert.equal(h.approvals.length, 1, 'the approval popup was raised');
      assert.equal(h.executed.length, 0, 'nothing was written');
      assert.equal(h.store.runs[0].status, 'declined');
    });
  }

  test(`0 writes without approval: ${action.id} when the popup itself fails`, async () => {
    const h = makeHarness([fetchRecipe({ action: { behaviour: action.id, params: {} } })], utc('2026-10-01T08:00:00Z'));
    h.approve.answer = 'throw';
    const engine = new AutomationEngine(h.ports);
    await engine.start();
    await engine.runNow('fetch');
    assert.equal(h.executed.length, 0);
    assert.equal(h.incidents.length, 1);
    assert.equal(h.incidents[0].stage, 'approval');
  });

  test(`${action.id} runs only after an explicit approval, once`, async () => {
    const h = makeHarness([fetchRecipe({ action: { behaviour: action.id, params: {} } })], utc('2026-10-01T08:00:00Z'));
    h.approve.answer = true;
    const engine = new AutomationEngine(h.ports);
    await engine.start();
    await engine.runNow('fetch');
    assert.equal(h.approvals.length, 1);
    assert.equal(h.executed.length, 1);
  });
}

test('read-only actions run unattended: no approval popup for any of them', async () => {
  for (const action of READERS) {
    const h = makeHarness([fetchRecipe({ action: { behaviour: action.id, params: {} } })], utc('2026-10-01T08:00:00Z'));
    h.approve.answer = false; // would block a writer; must not matter here
    const engine = new AutomationEngine(h.ports);
    await engine.start();
    await engine.runNow('fetch');
    assert.equal(h.approvals.length, 0, action.id);
    assert.equal(h.executed.length, 1, action.id);
  }
});

test('a recipe cannot declare itself read-only: the catalog decides, and an unknown behaviour runs nothing', async () => {
  const h = makeHarness([], utc('2026-10-01T08:00:00Z'));
  const tampered = fetchRecipe({ action: { behaviour: 'run-ticket', params: {} } }) as Recipe & { readOnly?: boolean };
  tampered.readOnly = true;
  h.store.file.recipes = [tampered];
  h.approve.answer = false;
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.runNow('fetch');
  assert.equal(h.approvals.length, 1);
  assert.equal(h.executed.length, 0);

  const bad = fetchRecipe({ id: 'bad', action: { behaviour: 'format-disk', params: {} } });
  const h2 = makeHarness([], utc('2026-10-01T08:00:00Z'));
  h2.store.rawText = undefined;
  const e2 = new AutomationEngine(h2.ports);
  await e2.start();
  await e2.upsert(bad); // bypass validation to prove the engine itself refuses
  await e2.runNow('bad');
  assert.equal(h2.executed.length, 0);
  assert.equal(h2.store.runs.at(-1)?.status, 'failed');
});

test('kill switch: nothing runs, no approval popup, no action, a visible warning', async () => {
  for (const behaviour of ['fetch-jira-tickets', 'run-ticket']) {
    const h = makeHarness([fetchRecipe({ action: { behaviour, params: {} } })], utc('2026-10-01T08:00:00Z'));
    h.kill.stopped = true;
    const engine = new AutomationEngine(h.ports);
    await engine.start();
    await engine.runNow('fetch');
    assert.equal(h.executed.length, 0);
    assert.equal(h.approvals.length, 0);
    assert.equal(h.store.runs[0].status, 'refused');
    assert.ok(h.notices.some((n) => n.level === 'warn' && n.message.includes('did not run')));
  }
});

test('a kill switch that cannot be read is a refusal, not a pass', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  h.kill.stopped = 'throw';
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.runNow('fetch');
  assert.equal(h.executed.length, 0);
  assert.equal(h.incidents[0].kind, 'guard_error');
});

test('degraded mode refuses the run', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  h.degradedText.value = 'The sidecar is not answering.';
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.runNow('fetch');
  assert.equal(h.executed.length, 0);
  assert.equal(h.store.runs[0].status, 'refused');
});

test('budget guard: a breached budget refuses before the approval popup and before the action', async () => {
  const h = makeHarness([fetchRecipe({ action: { behaviour: 'run-ticket', params: {} } })], utc('2026-10-01T08:00:00Z'));
  h.budgetText.value = 'Today\'s model-request budget is used up.';
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.runNow('fetch');
  assert.equal(h.approvals.length, 0);
  assert.equal(h.executed.length, 0);
  assert.equal(h.store.runs[0].status, 'refused');
  assert.match(h.store.runs[0].detail ?? '', /budget/i);
});

test('a failing action writes an incident report and a visible error; the run is recorded as failed', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  h.exec.mode = 'throw';
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.runNow('fetch');
  assert.deepEqual(h.incidents, [{ recipeId: 'fetch', stage: 'action', kind: 'action_failed' }]);
  assert.equal(h.store.runs[0].status, 'failed');
  assert.ok(h.notices.some((n) => n.level === 'error'));
  assert.equal(h.delivered.length, 0);
});

test('an action that reports failure, and an output that fails, each write an incident report', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  h.exec.mode = 'fail';
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.runNow('fetch');
  h.exec.mode = 'ok';
  h.output.fail = true;
  await engine.runNow('fetch');
  assert.deepEqual(h.incidents.map((i) => i.kind), ['action_failed', 'output_failed']);
});

test('a refused or declined run is not a failure: no incident report', async () => {
  const h = makeHarness([fetchRecipe({ action: { behaviour: 'log-work', params: {} } })], utc('2026-10-01T08:00:00Z'));
  h.approve.answer = false;
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.runNow('fetch');
  h.kill.stopped = true;
  await engine.runNow('fetch');
  assert.equal(h.incidents.length, 0);
});

test('the same recipe cannot run twice at once', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await Promise.all([engine.runNow('fetch'), engine.runNow('fetch')]);
  assert.equal(h.executed.length, 1);
});

test('delete removes the recipe and its state; pause stops Run-now neither', async () => {
  const h = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  await engine.setPaused('fetch', true);
  await engine.runNow('fetch'); // Run now is deliberate, so it still works
  assert.equal(h.executed.length, 1);
  await engine.remove('fetch');
  assert.equal(engine.list().length, 0);
  assert.equal(h.store.state.fetch, undefined);
});

test('two windows on one storage folder: each due time and each event runs once, in one of them', async () => {
  const pr: Recipe = fetchRecipe({ id: 'on-pr', name: 'On a new PR', trigger: { type: 'event', event: 'prOpened' } });
  const recipes = [fetchRecipe(), pr];
  const one = makeHarness(recipes, utc('2026-10-01T09:59:00Z'));
  const two = makeHarness(recipes, utc('2026-10-01T09:59:00Z'));
  two.ports.store = one.store; // the same folder; each window keeps its own memory
  const a = new AutomationEngine(one.ports);
  const b = new AutomationEngine(two.ports);
  await Promise.all([a.start(), b.start()]);
  const runs = () => one.executed.length + two.executed.length;
  one.clock.ms = two.clock.ms = utc('2026-10-01T10:00:05Z');
  await Promise.all([a.tick(), b.tick()]);
  assert.equal(runs(), 1, 'ten o\'clock, once');
  await Promise.all([a.onEvent('prOpened', '41'), b.onEvent('prOpened', '41')]);
  assert.equal(runs(), 2, 'one pull request, one run');
  await b.onEvent('prOpened', '42');
  assert.equal(runs(), 3, 'the next one is a new start');
  one.clock.ms = two.clock.ms = utc('2026-10-02T10:00:05Z');
  await Promise.all([a.tick(), b.tick()]);
  assert.equal(runs(), 4, 'the next day, once again');
});

test('a run missed by two windows is caught up, and told, once', async () => {
  const before = makeHarness([fetchRecipe()], utc('2026-10-01T08:00:00Z'));
  const first = new AutomationEngine(before.ports);
  await first.start();
  first.stop();
  const other = makeHarness([fetchRecipe()], utc('2026-10-01T13:20:00Z'));
  other.ports.store = before.store;
  before.clock.ms = utc('2026-10-01T13:20:00Z');
  await Promise.all([new AutomationEngine(before.ports).start(), new AutomationEngine(other.ports).start()]);
  assert.equal(before.executed.length + other.executed.length, 1);
  assert.equal([...before.notices, ...other.notices].filter((n) => n.message.includes('while VS Code was not running')).length, 1);
});

test('a start that cannot be claimed says so and holds back only its own recipe', async () => {
  const h = makeHarness([fetchRecipe({ id: 'one', name: 'One' }), fetchRecipe({ id: 'two', name: 'Two' })], utc('2026-10-01T09:59:30Z'));
  const claim = h.store.claim.bind(h.store);
  h.store.claim = async (key) => {
    if (key.startsWith('time|one|')) throw new Error('EIO');
    return claim(key);
  };
  const engine = new AutomationEngine(h.ports);
  await engine.start();
  h.clock.ms = utc('2026-10-01T10:00:05Z');
  await engine.tick();
  assert.deepEqual(h.store.runs.map((r) => r.recipeId), ['two']);
  assert.ok(h.notices.some((n) => /"One" did not run: .* EIO/.test(n.message)));
});
