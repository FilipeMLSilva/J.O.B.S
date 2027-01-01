import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Pace } from '../pace/pace.js';
import { FileStore } from '../automations/fileStore.js';
import { LEASE_FRESH_MS } from '../devagent/pipeline/runLease.js';
import { checkFlow } from './file.js';
import type { StepResult } from './engine.js';
import { FlowRunner } from './runner.js';
import { RunStore } from './runs.js';
import { FlowShelf } from './shelf.js';
import { stepDef } from './steps.js';
import type { Facts } from './facts.js';
import type { FlowFile } from './types.js';

const whole = (raw: Record<string, unknown>): FlowFile => {
  const c = checkFlow({ jobsFlow: 1, ...raw }, stepDef);
  assert.deepEqual(c.problems, []);
  return c.flow!;
};
const DAILY = whole({ id: 'daily', name: 'Daily', steps: { t: { use: 'on.time', with: { at: '10:00', zone: 'UTC' } }, work: { use: 'get.my-work' }, feed: { use: 'tell.inbox', with: { text: '=work.text' } } }, links: ['t -> work', 'work -> feed'] });
const review = (limits = {}): FlowFile =>
  whole({
    id: 'my-review', name: 'Review', limits,
    steps: { opened: { use: 'on.pr-opened' }, draft: { use: 'do.review-draft', with: { pr: '=opened.pr' } }, yes: { use: 'ask.show-text', with: { text: '=draft.review' }, after: '1 day' }, post: { use: 'write.post-review', with: { pr: '=opened.pr', text: '=yes.text' } } },
    links: ['opened -> draft', 'draft -> yes', 'yes.approved -> post'],
  });
const PR = (n: number) => ({ use: 'on.pr-opened' as const, given: { pr: `acme/widget#${n}`, title: 'A title' } });
const HOUR = 3_600_000;

/** One PC with as many windows as asked for, which share the disk, the clock and the list of what was done. */
async function pc() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-runner-'));
  const w = { dir, now: Date.UTC(2027, 0, 4, 9, 0), did: [] as string[], notices: [] as string[], stop: undefined as string | undefined, answers: {} as Record<string, () => StepResult | Promise<StepResult>>, stands: (): StepResult | 'gone' | undefined => undefined, facts: {} as Facts };
  const shelf = new FlowShelf(dir, () => w.now);
  let n = 0;
  const win = (): FlowRunner =>
    new FlowRunner({
      catalogue: stepDef,
      shelf: new FlowShelf(dir, () => w.now),
      runs: new RunStore(dir, `w${++n}`, () => w.now),
      claim: (k) => new FileStore(dir).claim(k),
      act: async (def, v) => {
        w.did.push(`${def.id} ${v['pr'] ?? v['text'] ?? ''}`.trim());
        return w.answers[def.id]?.() ?? { way: def.ways[0]!, given: Object.fromEntries(Object.keys(def.out).map((k) => [k, `the ${k}`])) };
      },
      settled: async () => w.stands(),
      facts: async () => w.facts,
      there: async () => undefined,
      hold: async () => w.stop,
      now: () => w.now,
      beat: () => () => undefined,
      notice: (t) => void w.notices.push(t),
      log: () => undefined,
    });
  const on = async (f: FlowFile): Promise<void> => (await shelf.save(f), shelf.turnOn(f));
  const runs = new RunStore(dir, 'reader', () => w.now);
  const ends = async (): Promise<string[]> => (await runs.all()).map((r) => r.lines.flatMap((l) => (l.t === 'over' ? [l.how] : []))[0] ?? 'open');
  return { w, win, shelf, on, runs, ends };
}
const all = async (ws: FlowRunner[], go: (r: FlowRunner) => Promise<unknown>): Promise<void> => {
  await Promise.all(ws.map(go));
  await Promise.all(ws.map((r) => r.idle()));
};

test('its time comes: one run, whatever the number of windows; and only while it is on', async () => {
  const { w, win, on, shelf, ends } = await pc();
  await on(DAILY);
  const ws = [win(), win(), win(), win()];
  await all(ws, (r) => r.tick());
  assert.deepEqual(w.did, [], 'not yet ten');
  w.now += HOUR;
  await all(ws, (r) => r.tick());
  await all(ws, (r) => r.tick());
  assert.deepEqual(w.did, ['get.my-work', 'tell.inbox the text']);
  assert.deepEqual(await ends(), ['done']);
  await shelf.turnOff('daily');
  w.now += 24 * HOUR;
  await all(ws, (r) => r.tick());
  assert.equal(w.did.length, 2);
  // switched on again in the afternoon: this morning is not made up for
  await shelf.turnOn(DAILY);
  w.now += HOUR;
  await all(ws, (r) => r.tick());
  assert.equal(w.did.length, 2);
});

test('the PC was off for three days: one late run, and it says it is late', async () => {
  const { w, win, on, runs } = await pc();
  await on(DAILY);
  w.now += 73 * HOUR;
  await all([win()], (r) => r.tick());
  const got = await runs.all();
  assert.equal(got.length, 1);
  assert.equal((got[0]!.lines[0] as { why: string }).why, 'late');
});

test('a pull request seen by four windows is drafted once, and the yes of one window posts it', async () => {
  const { w, win, on, runs, ends } = await pc();
  await on(review());
  const ws = [win(), win(), win(), win()];
  await all(ws, (r) => r.onEvent(PR(7)));
  assert.deepEqual(w.did, ['do.review-draft acme/widget#7']);
  const run = (await runs.all())[0]!.run;
  const said = await Promise.all(ws.map((r) => r.answer(run, 'yes', 'approved', { text: 'My words' })));
  await all(ws, (r) => r.tick());
  assert.equal(said.filter(Boolean).length, 1, 'the first answer counts');
  assert.deepEqual(w.did, ['do.review-draft acme/widget#7', 'write.post-review acme/widget#7']);
  assert.deepEqual(await ends(), ['done']);
});

test('a flow whose file was changed by any hand is off until the next yes; a new name is no change', async () => {
  const { w, win, on, shelf } = await pc();
  const f = review();
  await on(f);
  await shelf.save({ ...f, name: 'Another name' });
  assert.equal((await shelf.all())[0]!.on, true);
  await shelf.save({ ...f, limits: { ...f.limits, runsPerHour: 99 } });
  const now = (await shelf.all())[0]!;
  assert.deepEqual([now.on, now.changed], [false, true]);
  await all([win()], (r) => r.onEvent(PR(7)));
  assert.deepEqual(w.did, []);
});

test('a flow with a step that cannot run yet is shown with the reason, and is not on', async () => {
  const { w, on } = await pc();
  await on(review());
  const f = (await new FlowShelf(w.dir, () => w.now, new Set(['write.post-review'])).all())[0]!;
  assert.equal(f.on, false);
  assert.deepEqual(f.problems, ['"Post the review" cannot run in a flow yet.']);
});

test('Stop all holds a run at its next step; when it is lifted the run goes on by itself', async () => {
  const { w, win, on, ends } = await pc();
  await on(DAILY);
  const r = win();
  w.answers['get.my-work'] = () => ((w.stop = 'Everything is stopped.'), { way: 'done', given: { text: 'x' } });
  w.now += HOUR;
  await all([r], (x) => x.tick());
  assert.deepEqual(w.did, ['get.my-work']);
  assert.deepEqual([...r.held.values()], ['Everything is stopped.']);
  w.stop = undefined;
  await all([r], (x) => x.tick());
  assert.deepEqual(w.did, ['get.my-work', 'tell.inbox x']);
  assert.deepEqual(await ends(), ['done']);
});

test('switched off while a question waits: the yes comes too late, and nothing is posted', async () => {
  const { w, win, on, shelf, runs, ends } = await pc();
  await on(review());
  const r = win();
  await all([r], (x) => x.onEvent(PR(7)));
  await shelf.turnOff('my-review');
  await r.answer((await runs.all())[0]!.run, 'yes', 'approved', { text: 'x' });
  await r.idle();
  assert.deepEqual(w.did, ['do.review-draft acme/widget#7']);
  assert.deepEqual(await ends(), ['stopped']);
});

test('the window dies in a step; the next one goes on from there', async () => {
  const { w, win, on, ends } = await pc();
  await on(DAILY);
  w.now += HOUR;
  let reached!: () => void;
  const there = new Promise<void>((ok) => (reached = ok));
  w.answers['get.my-work'] = () => (reached(), new Promise(() => undefined));
  void win().tick();
  await there;
  delete w.answers['get.my-work'];
  const next = win();
  await all([next], (x) => x.tick());
  assert.equal(w.did.length, 1, 'the other window may still be alive');
  w.now += LEASE_FRESH_MS + 1;
  await all([next], (x) => x.tick());
  assert.deepEqual(w.did, ['get.my-work', 'get.my-work', 'tell.inbox the text']);
  assert.deepEqual(await ends(), ['done']);
});

test('three failures in a row switch the flow off, with one line that says why', async () => {
  const { w, win, on, shelf } = await pc();
  await on(DAILY);
  const r = win();
  w.answers['get.my-work'] = () => {
    throw new Error('Jira said no.');
  };
  for (let day = 0; day < 5; day++) {
    w.now += day ? 24 * HOUR : HOUR;
    await all([r], (x) => x.tick());
  }
  assert.equal((await shelf.all())[0]!.on, false);
  assert.equal(w.notices.length, 3);
  assert.match(w.notices[0]!, /stopped at "My open work"\. Jira said no\./);
  assert.match(w.notices[2]!, /failed 3 times in a row, so it is switched off\. Jira said no\./);
});

test('the credits of the day: when they are gone nothing that spends starts, and tomorrow it goes on', async () => {
  const { w, win, on, ends } = await pc();
  await on(review({ again: 'skip', runsPerHour: 10, creditsPerDay: 20 }));
  w.answers['do.review-draft'] = () => ({ way: 'done', given: { review: 'x' }, credits: 12 });
  const r = win();
  for (const n of [1, 2, 3]) await all([r], (x) => x.onEvent(PR(n)));
  assert.equal(w.did.length, 2);
  assert.match([...r.held.values()][0]!, /20 credits for today/);
  w.now += 24 * HOUR;
  await all([r], (x) => x.tick());
  assert.equal(w.did.length, 3);
  assert.equal((await ends()).filter((e) => e === 'open').length, 1, 'the first two ended without an answer; this one still asks');
});

test('run by hand: also when it is off, never without knowing what it is about, and a refusal is said', async () => {
  const { w, win, shelf } = await pc();
  await shelf.save(review());
  await shelf.save(DAILY);
  const r = win();
  assert.match((await r.runNow('my-review'))!, /which one: the pull request/);
  assert.equal(await r.runNow('my-review', { pr: 'acme/widget#3', title: '' }), undefined);
  assert.match((await r.runNow('my-review', { pr: 'acme/widget#3', title: '' }))!, /still at work/);
  assert.equal(await r.runNow('daily'), undefined);
  assert.match((await r.runNow('gone'))!, /not here/);
  await r.idle();
  assert.deepEqual(w.did.sort(), ['do.review-draft acme/widget#3', 'get.my-work', 'tell.inbox the text']);
});

test('ten pull requests at once all get their draft, two at a time', async () => {
  const { w, win, on } = await pc();
  await on(review());
  const r = win();
  let now = 0;
  let most = 0;
  w.answers['do.review-draft'] = async () => {
    most = Math.max(most, ++now);
    // the first waits for a second one to be in (a slow disk once kept it out for longer than a fixed pause); then both stay a moment, so a third would be seen
    for (let n = 0; most < 2 && n < 500; n++) await new Promise((ok) => setTimeout(ok, 10));
    await new Promise((ok) => setTimeout(ok, 40));
    now--;
    return { way: 'done', given: { review: 'x' } };
  };
  await Promise.all(Array.from({ length: 10 }, (_x, n) => r.onEvent(PR(n + 1))));
  await r.idle();
  assert.equal(w.did.length, 10);
  assert.equal(most, 2);
});

test('a flow for one ticket at a time: what happens meanwhile waits in line and none is lost', async () => {
  const { w, win, on } = await pc();
  await on(review({ again: 'skip', runsPerHour: 10, atOnce: 1 }));
  const r = win();
  let now = 0;
  let most = 0;
  w.answers['do.review-draft'] = async () => {
    most = Math.max(most, ++now);
    await new Promise((ok) => setTimeout(ok, 20));
    now--;
    return { way: 'done', given: { review: 'x' } };
  };
  await Promise.all([1, 2, 3, 4].map((n) => r.onEvent(PR(n))));
  await r.idle();
  assert.equal(w.did.length, 4);
  assert.equal(most, 1);
});

/** A service that said to slow down: what asks it waits until the test lets the time pass. */
function slowService() {
  let t = 1_000_000;
  let wake: (() => void)[] = [];
  const p = new Pace({ rules: () => ({ atOnce: 9, perMinute: 999, writeGapMs: 0 }), now: () => t, random: () => 0, after: (_ms, fn) => (wake.push(fn), () => void (wake = wake.filter((x) => x !== fn))) });
  p.limited({ service: 'ai' }, HOUR);
  return { ask: async () => (await p.enter({ service: 'ai' }))({}), pass: (ms: number) => ((t += ms), wake.splice(0).forEach((f) => f())) };
}
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  assert(ok(), 'it never came');
};

test('Runs that wait for a service give their place to the others, say why, and go on by themselves without failing', async () => {
  const { w, win, on, ends } = await pc();
  const s = slowService();
  await on(review());
  await on(DAILY);
  w.answers['do.review-draft'] = async () => (await s.ask(), { way: 'done', given: { review: 'the review' } });
  const r = win();
  for (const n of [1, 2, 3]) await r.onEvent(PR(n));
  await until(() => w.did.length === 3);
  w.now += HOUR;
  await r.tick();
  await until(() => w.did.includes('tell.inbox the text'));
  assert.equal(w.did.filter((x) => x.startsWith('do.review-draft')).length, 3, 'asked once each');
  const waiting = (await new RunStore(w.dir, 'x', () => w.now).all()).find((x) => x.flow.id === 'my-review')!;
  assert.match(r.heldBecause(waiting.run)!, /^Copilot asked to slow down\. It goes on by itself at \d\d:\d\d\.$/);
  s.pass(HOUR);
  await r.idle();
  assert.deepEqual((await ends()).sort(), ['done', 'open', 'open', 'open'], 'the three now show their text to the person');
  assert.equal(w.did.filter((x) => x.startsWith('do.review-draft')).length, 3, 'and none was done twice');
  assert.deepEqual(w.notices, []);
});

test('A run that waits for a service can be stopped at once; while everything is stopped it keeps waiting', async () => {
  const { w, win, on, ends } = await pc();
  const s = slowService();
  await on(review());
  w.answers['do.review-draft'] = async () => (await s.ask(), { way: 'done', given: { review: 'the review' } });
  const r = win();
  await r.onEvent(PR(1));
  await until(() => w.did.length === 1);
  const run = (await new RunStore(w.dir, 'x', () => w.now).all())[0]!.run;
  await until(() => /asked to slow down/.test(r.heldBecause(run) ?? ''));
  const stopped = r.stop(run);
  s.pass(1);
  assert.equal(await stopped, true);
  assert.deepEqual(await ends(), ['stopped']);
  assert.deepEqual(w.notices, []);
});

test('stopped in the middle of a step: that step is finished, no other begins, and it does not ask either', async () => {
  const { w, win, on, ends } = await pc();
  await on(review());
  let go = (): void => undefined;
  w.answers['do.review-draft'] = async () => (await new Promise<void>((ok) => (go = ok)), { way: 'done', given: { review: 'the review' } });
  const r = win();
  await r.onEvent(PR(1));
  await until(() => w.did.length === 1);
  const run = (await new RunStore(w.dir, 'x', () => w.now).all())[0]!.run;
  assert.equal(await r.stop(run), true);
  assert.equal(r.heldBecause(run), 'It stops after this step.');
  go();
  await r.idle();
  assert.deepEqual(await ends(), ['stopped']);
});

// ---- starts by tag and ticket, flows inside flows, and work that goes on by itself

const SPIKE = whole({ id: 'spike', name: 'Spike', steps: { t: { use: 'on.tag', with: { tags: ['ready'] } }, w: { use: 'if.ticket', with: { if: ['title contains [SPIKE]'] } }, note: { use: 'tell.inbox', with: { text: '=t.title' } } }, links: ['t -> w', 'w.yes -> note'] });
const MOVED = whole({ id: 'moved', name: 'Moved', steps: { t: { use: 'on.ticket', with: { when: 'moves to a status', value: 'Blocked' } }, note: { use: 'tell.inbox', with: { text: '=t.title' } } }, links: ['t -> note'] });
const FIX = whole({ id: 'fix-it', name: 'Fix it', steps: { t: { use: 'on.by-hand', with: { about: 'a pull request' } }, fix: { use: 'do.fix', with: { pr: '=t.pr' } }, note: { use: 'tell.inbox', with: { text: 'fixed' } }, bad: { use: 'tell.inbox', with: { text: 'not fixed' } } }, links: ['t -> fix', 'fix.done -> note', 'fix.failed -> bad'] });
const OUTER = whole({ id: 'outer', name: 'Outer', steps: { t: { use: 'on.by-hand', with: { about: 'a pull request' } }, inner: { use: 'do.flow', with: { flow: 'fix-it' } }, end: { use: 'tell.inbox', with: { text: 'outer went on' } } }, links: ['t -> inner', 'inner.done -> end'] });
const AT = { pr: 'acme/widget#7' };

test('a flow that starts with a tag is given its ticket, and its condition decides on what is known now', async () => {
  const { w, win, on, ends } = await pc();
  await on(SPIKE);
  const r = win();
  assert.deepEqual((await r.onTags()).map((f) => f.id), ['spike']);
  w.facts = { title: '[SPIKE] Try the new cache' };
  assert.equal(await r.startOn('spike', { ticket: 'ABC-1', title: 'Try the new cache' }), undefined);
  await r.idle();
  w.facts = { title: 'Plain work' };
  await r.startOn('spike', { ticket: 'ABC-2', title: 'Plain work' });
  await r.idle();
  assert.deepEqual(w.did, ['tell.inbox Try the new cache']);
  assert.deepEqual(await ends(), ['done', 'done']);
});

test('a flow that is off takes nothing', async () => {
  const { win, shelf } = await pc();
  await shelf.save(SPIKE);
  assert.match((await win().startOn('spike', { ticket: 'ABC-1' }))!, /not switched on/);
});

test('a ticket change starts only the flow that waits for that change, once among the windows', async () => {
  const { w, win, on } = await pc();
  await on(MOVED);
  const ev = (value: string, mark: string) => ({ use: 'on.ticket' as const, given: { ticket: 'ABC-1', title: 'A title' }, change: { when: 'moves to a status', value, mark } });
  const ws = [win(), win(), win()];
  await all(ws, (r) => r.onEvent(ev('In Progress', 'a|1')));
  assert.deepEqual(w.did, []);
  await all(ws, (r) => r.onEvent(ev('blocked', 'b|2')));
  assert.deepEqual(w.did, ['tell.inbox A title']);
  await all(ws, (r) => r.onEvent(ev('blocked', 'b|4')));
  assert.equal(w.did.length, 2, 'it was blocked again later');
});

test('work that goes on by itself is begun once and looked at until it ends, also after a reload', async () => {
  const { w, win, on, ends } = await pc();
  await on(FIX);
  w.answers['do.fix'] = () => ({ way: 'done', under: true });
  const a = win();
  assert.equal(await a.runNow('fix-it', AT), undefined);
  await a.idle();
  for (let i = 0; i < 3; i++) await all([a], (r) => r.tick());
  assert.equal(w.did.filter((d) => d.startsWith('do.fix')).length, 1);
  assert.deepEqual(await ends(), ['open']);
  w.stands = () => ({ way: 'done', credits: 2 });
  w.now += LEASE_FRESH_MS + 1;
  await all([win()], (r) => r.tick());
  assert.deepEqual(w.did.slice(1), ['tell.inbox fixed']);
  assert.deepEqual(await ends(), ['done']);
});

test('a flow inside a flow: the outer one waits for it and goes on with how it ended; stopping the outer one stops both', async () => {
  const { w, win, on, ends, runs } = await pc();
  await on(FIX);
  await on(OUTER);
  w.answers['do.fix'] = () => ({ way: 'done', under: true });
  const r = win();
  await r.runNow('outer', AT);
  await r.idle();
  await all([r], (x) => x.tick());
  assert.deepEqual(w.did.map((d) => d.split(' ')[0]), ['do.fix']);
  assert.deepEqual(await ends(), ['open', 'open']);
  w.stands = () => ({ way: 'done' });
  for (let i = 0; i < 3; i++) await all([r], (x) => x.tick());
  assert.deepEqual(w.did.slice(1), ['tell.inbox fixed', 'tell.inbox outer went on']);
  assert.deepEqual(await ends(), ['done', 'done']);
  w.stands = () => undefined;
  await r.runNow('outer', { pr: 'acme/widget#8' });
  await r.idle();
  await all([r], (x) => x.tick());
  const open = (await runs.all()).filter((x) => x.flow.id === 'outer' && !x.lines.some((l) => l.t === 'over'));
  assert.equal(open.length, 1);
  assert.equal(await r.stop(open[0]!.run), true);
  assert.ok(!(await ends()).includes('open'));
});

test('flows that lead back to themselves do not begin again, and one that needs a ticket says so', async () => {
  const { w, win, on, runs } = await pc();
  const loop = (id: string, to: string): FlowFile => whole({ id, name: id, steps: { t: { use: 'on.by-hand', with: { about: 'a pull request' } }, in: { use: 'do.flow', with: { flow: to } }, out: { use: 'tell.inbox', with: { text: 'x' } } }, links: ['t -> in', 'in.failed -> out'] });
  await on(loop('one', 'two'));
  await on(loop('two', 'one'));
  const r = win();
  await r.runNow('one', AT);
  await r.idle();
  assert.equal((await runs.all()).length, 1);
  assert.deepEqual(w.did, ['tell.inbox x']);
  assert.match((await r.runNow('one'))!, /which one/);
});
