import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FlowEngine, type EnginePorts, type Going, type StepResult } from './engine.js';
import { checkFlow } from './file.js';
import type { Line } from './state.js';
import { stepDef } from './steps.js';
import type { StepDef, Value } from './types.js';

const DAY = 86_400_000;
const REVIEW = {
  jobsFlow: 1, id: 'my-review', name: 'Review',
  steps: {
    opened: { use: 'on.pr-opened' },
    draft: { use: 'do.review-draft', with: { pr: '=opened.pr' } },
    yes: { use: 'ask.show-text', with: { text: '=draft.review' }, after: '1 day' },
    post: { use: 'write.post-review', with: { pr: '=opened.pr', text: '=yes.text' } },
  },
  links: ['opened -> draft', 'draft -> yes', 'yes.approved -> post'],
};
const LIST = {
  jobsFlow: 1, id: 'list', name: 'List',
  steps: { hand: { use: 'on.by-hand' }, work: { use: 'get.my-work' }, feed: { use: 'tell.inbox', with: { text: '=work.text' } } },
  links: ['hand -> work', 'work -> feed'],
};

/** A world with one run in it. `die`: the window is gone at that moment: the call never comes back to the engine. */
function world(raw: unknown, over: Partial<EnginePorts> = {}) {
  const c = checkFlow(raw, stepDef);
  assert.deepEqual(c.problems, []);
  const disk: Line[] = [];
  const did: { use: string; values: Record<string, Value> }[] = [];
  const w = { now: 1000, disk, did, held: undefined as string | undefined, there: undefined as boolean | undefined, answers: {} as Record<string, () => StepResult> };
  const ports: EnginePorts = {
    catalogue: stepDef,
    write: async (_r, l) => (disk.push(structuredClone(l)), l),
    act: async (def: StepDef, values) => {
      did.push({ use: def.id, values });
      const a = w.answers[def.id];
      if (a) return a();
      return { way: def.ways[0]!, given: Object.fromEntries(Object.keys(def.out).map((k) => [k, `${k} of ${def.id}`])) };
    },
    there: async () => w.there,
    hold: async () => w.held,
    now: () => w.now,
    ...over,
  };
  const engine = new FlowEngine(ports);
  const fresh = (): Going => ({ run: 'r1', flow: c.flow!, links: c.links, lines: structuredClone(disk) });
  const start = (given = { pr: 'acme/widget#7', title: 'A title' }): Going => {
    disk.push({ t: 'start', at: w.now, run: 'r1', flow: c.flow!.id, mark: 'm', why: 'event', given });
    return fresh();
  };
  const uses = (): string[] => did.map((d) => d.use);
  return { w, engine, start, fresh, uses };
}

test('a flow goes by itself to the question, and after the yes to its end, with the approved words', async () => {
  const { w, engine, start, uses } = world(REVIEW);
  const g = start();
  const a = await engine.go(g);
  assert.equal(a.state.steps.yes, 'asks');
  assert.equal(a.state.asks.yes!.until, 1000 + DAY);
  assert.deepEqual(uses(), ['do.review-draft'], 'nothing is posted before the yes');
  assert.equal(await engine.answer(g, 'yes', 'approved', { text: 'My own words' }), true);
  const b = await engine.go(g);
  assert.equal(b.state.over!.how, 'done');
  assert.deepEqual(w.did[1], { use: 'write.post-review', values: { pr: 'acme/widget#7', text: 'My own words' } });
});

test('a line is on the disk before its step happens', async () => {
  const { w, engine, start } = world(REVIEW);
  let seen: string[] = [];
  w.answers['do.review-draft'] = () => ((seen = w.disk.map((l) => l.t)), { way: 'done', given: { review: 'x' } });
  await engine.go(start());
  assert.deepEqual(seen, ['start', 'begin']);
  // a disk that refuses the line: the step does not happen at all
  const bad = world(REVIEW, { write: async () => Promise.reject(new Error('disk full')) });
  await assert.rejects(bad.engine.go(bad.start()), /disk full/);
  assert.deepEqual(bad.uses(), []);
});

test('no answer is never a yes: the time runs out, and a late yes changes nothing', async () => {
  const { w, engine, start, uses } = world(REVIEW);
  const g = start();
  await engine.go(g);
  assert.equal(await engine.late(g), false, 'there is still time');
  w.now += DAY;
  assert.equal(await engine.answer(g, 'yes', 'approved', { text: 'x' }), false, 'too late, also when nobody had looked yet');
  assert.equal(await engine.late(g), true);
  const r = await engine.go(g);
  assert.equal(r.state.ways.yes, 'noAnswer');
  assert.equal(r.state.steps.post, 'out');
  assert.equal(r.state.over!.how, 'done');
  assert.ok(!uses().includes('write.post-review'));
});

test('the first answer counts, and an unknown one is refused', async () => {
  const { engine, start } = world(REVIEW);
  const g = start();
  await engine.go(g);
  assert.equal(await engine.answer(g, 'yes', 'sure'), false);
  assert.equal(await engine.answer(g, 'yes', 'notNow'), true);
  assert.equal(await engine.answer(g, 'yes', 'approved', { text: 'x' }), false);
});

/** The window dies inside `use`: the line "begin" is there, the line "end" never comes. */
async function diesIn(use: string, raw: unknown, before?: (x: ReturnType<typeof world>, g: Going) => Promise<void>) {
  const x = world(raw);
  const g = x.start();
  if (before) await before(x, g);
  let reached!: () => void;
  const there = new Promise<void>((r) => (reached = r));
  x.w.answers[use] = () => (reached(), new Promise(() => undefined) as never);
  void x.engine.go(g);
  await there;
  delete x.w.answers[use];
  x.w.did.length = 0;
  return x;
}
const toPost = async (x: ReturnType<typeof world>, g: Going): Promise<void> => {
  await x.engine.go(g);
  await x.engine.answer(g, 'yes', 'approved', { text: 'ok' });
};

test('another window goes on from the record: a read is done again', async () => {
  const x = await diesIn('get.my-work', LIST);
  const r = await x.engine.go(x.fresh(), false);
  assert.deepEqual(x.uses(), ['get.my-work', 'tell.inbox']);
  assert.equal(r.state.over!.how, 'done');
});

test('an interrupted write is never repeated by itself', async () => {
  for (const [there, says] of [[true, null], [false, /before it was written/], [undefined, /could not check/]] as const) {
    const x = await diesIn('write.post-review', REVIEW, toPost);
    x.w.there = there;
    const g = x.fresh();
    const r = await x.engine.go(g, false);
    assert.deepEqual(x.uses(), [], `there: ${there}`);
    if (!says) {
      assert.equal(r.state.over!.how, 'done');
      continue;
    }
    assert.equal(r.state.steps.post, 'asks');
    assert.match(r.state.asks.post!.note!, says);
    assert.equal(r.state.asks.post!.until, undefined, 'it waits for the person, however long');
    x.w.now += 30 * DAY;
    assert.equal(await x.engine.late(g), false);
    await x.engine.answer(g, 'post', 'yes');
    assert.deepEqual(x.uses(), ['write.post-review'], 'once, on a yes');
    assert.equal((await x.engine.go(g)).state.over!.how, 'done');
  }
});

test('an interrupted step that spends asks first, and a no ends it as failed', async () => {
  const x = await diesIn('do.review-draft', REVIEW);
  const g = x.fresh();
  const r = await x.engine.go(g, false);
  assert.match(r.state.asks.draft!.note!, /costs credits again/);
  await x.engine.answer(g, 'draft', 'no');
  const end = await x.engine.go(g);
  assert.deepEqual(x.uses(), []);
  assert.equal(end.state.over!.how, 'failed');
});

test('a hold stops before the next step, also in a run that was picked up, and a guard that breaks is a no', async () => {
  const { w, engine, start, uses } = world(LIST);
  const g = start({} as never);
  w.held = 'Everything is stopped.';
  assert.equal((await engine.go(g)).held, 'Everything is stopped.');
  assert.deepEqual(uses(), []);
  w.held = undefined;
  assert.equal((await engine.go(g)).state.over!.how, 'done');

  const x = await diesIn('get.my-work', LIST);
  x.w.held = 'Paused.';
  assert.equal((await x.engine.go(x.fresh(), false)).held, 'Paused.');
  assert.deepEqual(x.uses(), []);

  const y = world(LIST, { hold: async () => Promise.reject(new Error('no file')) });
  assert.match((await y.engine.go(y.start())).held!, /could not be checked.*no file/);
  assert.deepEqual(y.uses(), []);
});

test('only a read is tried again by itself; a failure with nowhere to go ends the run as failed and names the step', async () => {
  const fail = (): never => {
    throw new Error('no network');
  };
  const a = world(LIST);
  a.w.answers['get.my-work'] = fail;
  const r = await a.engine.go(a.start());
  assert.deepEqual(a.uses(), ['get.my-work', 'get.my-work', 'get.my-work']);
  assert.equal(r.state.over!.how, 'failed');
  assert.equal(r.state.over!.note, 'My open work');
  assert.equal(r.state.steps.feed, 'out');

  const b = world(REVIEW);
  const g = b.start();
  await toPost(b, g);
  b.w.answers['write.post-review'] = fail;
  assert.equal((await b.engine.go(g)).state.over!.how, 'failed');
  assert.equal(b.uses().filter((u) => u === 'write.post-review').length, 1);
});

test('a way the step does not have is a failure, and a stopped run stays stopped', async () => {
  const a = world(REVIEW);
  a.w.answers['do.review-draft'] = () => ({ way: 'maybe', given: { review: 'x' } });
  const r = await a.engine.go(a.start());
  assert.equal(r.state.ways.draft, 'failed');
  assert.deepEqual(r.state.given.draft, {});

  const b = world(REVIEW);
  const g = b.start();
  await b.engine.go(g);
  await b.engine.stop(g, 'You stopped it.');
  assert.equal(await b.engine.answer(g, 'yes', 'approved', { text: 'x' }), false);
  assert.equal((await b.engine.go(g)).state.over!.how, 'stopped');
  assert.ok(!b.uses().includes('write.post-review'));
});
