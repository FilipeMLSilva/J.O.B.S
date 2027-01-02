import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { LEASE_FRESH_MS } from '../devagent/pipeline/runLease.js';
import { FlowEngine, type EnginePorts, type Going } from './engine.js';
import { checkFlow } from './file.js';
import { Lost, readRun, RunStore, type Held } from './runs.js';
import type { Given } from './state.js';
import { stepDef } from './steps.js';
import type { FlowFile } from './types.js';

const REVIEW = checkFlow(
  {
    jobsFlow: 1, id: 'my-review', name: 'Review',
    steps: {
      opened: { use: 'on.pr-opened' },
      draft: { use: 'do.review-draft', with: { pr: '=opened.pr' } },
      yes: { use: 'ask.show-text', with: { text: '=draft.review' }, after: '1 day' },
      post: { use: 'write.post-review', with: { pr: '=opened.pr', text: '=yes.text' } },
      tell: { use: 'tell.inbox', with: { text: 'Posted' } },
    },
    links: ['opened -> draft', 'draft -> yes', 'yes.approved -> post', 'post -> tell'],
  },
  stepDef,
);
const flow = REVIEW.flow!;
const START = { mark: 'm', why: 'event' as const, subject: 'acme/widget#7', given: { pr: 'acme/widget#7', title: 'A title' } };
const none = async (): Promise<void> => undefined;

async function disk(): Promise<{ dir: string; clock: { now: number }; win: (name: string) => RunStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-runs-'));
  const clock = { now: 1_700_000_000_000 };
  return { dir, clock, win: (name) => new RunStore(dir, name, () => clock.now) };
}
const begun = async (s: RunStore, f: FlowFile = flow, over = {}): Promise<string> => {
  const r = await s.begin(f, { ...START, ...over }, none);
  assert.ok('run' in r, JSON.stringify(r));
  return r.run;
};

test('one window carries a run; when it goes quiet another takes it, and the first one can no longer write', async () => {
  const { clock, win } = await disk();
  const a = win('a');
  const b = win('b');
  const run = await begun(a);
  const mine = (await a.take(run))!;
  await mine.write({ t: 'begin', at: 1, step: 'draft' });
  assert.equal(await b.take(run), undefined);
  assert.equal(await a.take(run), undefined, 'nor twice by the same window');
  clock.now += LEASE_FRESH_MS + 1;
  const theirs = (await b.take(run))!;
  assert.deepEqual(theirs.lines.map((l) => l.t), ['start', 'begin']);
  await assert.rejects(mine.write({ t: 'end', at: 2, step: 'draft', way: 'done' }), Lost);
  assert.equal(await mine.beat(), false);
  await mine.free();
  assert.equal(await a.take(run), undefined, 'a window that lost the run cannot give it away');
  await theirs.free();
  assert.ok(await a.take(run), 'a run that was let go is free at once');
});

test('a beat keeps a run, however long its step takes', async () => {
  const { clock, win } = await disk();
  const run = await begun(win('a'));
  const mine = (await win('a').take(run))!;
  for (let n = 0; n < 5; n++) {
    clock.now += LEASE_FRESH_MS - 1000;
    assert.equal(await mine.beat(), true);
    assert.equal(await win('b').take(run), undefined);
  }
});

test('eight windows at once: one start per subject, and one carrier', async () => {
  const { win } = await disk();
  const all = Array.from({ length: 8 }, (_x, n) => win(`w${n}`));
  const starts = await Promise.all(all.map((s) => s.begin(flow, START, none)));
  assert.equal(starts.filter((r) => 'run' in r).length, 1);
  const run = (starts.find((r) => 'run' in r) as { run: string }).run;
  const held = await Promise.all(all.map((s) => s.take(run)));
  assert.equal(held.filter(Boolean).length, 1);
});

test('a torn line, a line of a window that had lost the run, and a stray word are not read', async () => {
  const { dir, win } = await disk();
  const run = await begun(win('a'));
  const file = path.join(dir, 'flows', 'runs', `${run}.jsonl`);
  const one = (await win('a').take(run))!;
  await one.write({ t: 'begin', at: 1, step: 'draft' });
  await one.free();
  await fs.appendFile(file, '{"n":1,"t":"end","at":2,"st'); // the power went
  const two = (await win('b').take(run))!;
  await two.write({ t: 'end', at: 3, step: 'draft', way: 'done', given: { review: 'x' } });
  await fs.appendFile(file, '{"n":1,"t":"over","at":4,"how":"stopped"}\nhello\nnull\n');
  const kept = (await win('c').all())[0]!;
  assert.deepEqual(kept.lines.map((l) => l.t), ['start', 'begin', 'end']);
  assert.equal(readRun('', 'x'), undefined);
  assert.equal(readRun('{"n":0,"t":"flow","flow":{"steps":{}}}', 'x'), undefined, 'a run without its start is not a run');
});

test('the limits: the same subject once; a full flow keeps the others in line, and a person goes first', async () => {
  const { clock, win } = await disk();
  const s = win('a');
  const small: FlowFile = { ...flow, limits: { again: 'skip', runsPerHour: 2, atOnce: 5 } };
  const turn = async (run: string, works = true): Promise<string | undefined> => {
    const h = (await s.take(run))!;
    const no = await s.turn(h, () => works);
    await h.free();
    return no;
  };
  assert.equal(await turn(await begun(s, small)), undefined);
  assert.match(((await s.begin(small, START, none)) as { not: string }).not, /still at work/);
  assert.equal(await turn(await begun(s, small, { subject: 'acme/widget#8' })), undefined);
  const nine = await begun(s, small, { subject: 'acme/widget#9' });
  assert.match((await turn(nine))!, /2 times in the last hour.*waits for its turn/);
  assert.equal(await turn(await begun(s, small, { subject: 'acme/widget#10', why: 'hand' })), undefined, 'a person who presses Run never waits for a limit');
  clock.now += 3_600_000;
  assert.equal(await turn(nine), undefined, 'kept, and its turn comes');
  const one: FlowFile = { ...small, limits: { ...small.limits, runsPerHour: 60, atOnce: 1 } };
  const next = await begun(s, one, { subject: 'acme/widget#11' });
  assert.match((await turn(next))!, /at work on 1 already/);
  assert.equal(await turn(next, false), undefined, 'the ones that only wait for a person take no place');
});

test('"replace" stops the old run before the new one exists', async () => {
  const { win } = await disk();
  const s = win('a');
  const f: FlowFile = { ...flow, limits: { again: 'replace', runsPerHour: 10 } };
  const old = await begun(s, f);
  const seen: string[] = [];
  const r = await s.begin(f, START, async (k) => void seen.push(k.run, String((await s.all()).length)));
  assert.deepEqual(seen, [old, '1']);
  assert.ok('run' in r);
});

test('a secret is not kept, and the run goes on with what was kept', async () => {
  const { dir, win } = await disk();
  const run = await begun(win('a'));
  const h = (await win('a').take(run))!;
  const token = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
  const kept = await h.write({ t: 'end', at: 1, step: 'draft', way: 'done', given: { review: `use ${token} here` } });
  assert.ok(!JSON.stringify(kept).includes(token));
  assert.ok(!(await fs.readFile(path.join(dir, 'flows', 'runs', `${run}.jsonl`), 'utf8')).includes(token));
});

test('runs that ended long ago go away; open ones stay', async () => {
  const { clock, win } = await disk();
  const s = win('a');
  const done = await begun(s);
  await (await s.take(done))!.write({ t: 'over', at: 1, how: 'done' });
  const open = await begun(s, flow, { subject: 'x' });
  clock.now += 31 * 86_400_000;
  const now = await begun(s, flow, { subject: 'y' });
  assert.deepEqual((await s.all()).map((r) => r.run), [now, open]);
});

test('a name that is not one of a run never becomes a path', async () => {
  const { win } = await disk();
  await assert.rejects(win('a').take('../../settings'), /not the name of a run/);
});

test('killed at every point of a run and picked up by the next window: one review, and the same end', async () => {
  // the window dies just before, or just after, each line reaches the disk
  for (let dieAt = 1; dieAt <= 9; dieAt++) {
    for (const when of ['before', 'after'] as const) {
      const { clock, win } = await disk();
      const posted: string[] = [];
      const fed: string[] = [];
      const dead = new Error('the window died');
      const engineOf = (h: Held, alive: { lines: number }): { e: FlowEngine; g: Going } => {
        const ports: EnginePorts = {
          catalogue: stepDef,
          write: async (_r, l) => {
            alive.lines--;
            if (alive.lines === 0 && when === 'before') throw dead;
            const k = await h.write(l);
            if (alive.lines === 0) throw dead;
            return k;
          },
          act: async (def, v) => {
            if (def.id === 'write.post-review') posted.push(String(v['text']));
            if (def.id === 'tell.inbox') fed.push(String(v['text']));
            const given: Given = def.id === 'do.review-draft' ? { review: 'The draft' } : {};
            return { way: def.ways[0]!, given };
          },
          there: async () => posted.length > 0,
          hold: async () => undefined,
          now: () => clock.now,
        };
        return { e: new FlowEngine(ports), g: { run: h.run, flow: h.flow, links: REVIEW.links, lines: h.lines } };
      };
      const run = await begun(win('a'));
      let over = false;
      for (let life = 0; life < 6 && !over; life++) {
        const h = (await win(`w${life}`).take(run))!;
        const { e, g } = engineOf(h, { lines: life === 0 ? dieAt : Infinity });
        try {
          let r = await e.go(g, false);
          while (!r.state.over) {
            const [step, ask] = Object.entries(r.state.asks)[0]!;
            await e.answer(g, step, ask.again ? 'yes' : 'approved', ask.again ? undefined : { text: 'The draft' });
            r = await e.go(g);
          }
          over = r.state.over.how === 'done';
          assert.ok(over, `line ${dieAt} ${when}: ${JSON.stringify(r.state.over)}`);
        } catch (err) {
          if (err !== dead) throw err;
          clock.now += LEASE_FRESH_MS + 1;
        }
      }
      assert.ok(over, `line ${dieAt} ${when}: it reaches its end`);
      assert.deepEqual(posted, ['The draft'], `line ${dieAt} ${when}: posted once`);
      assert.ok(fed.length >= 1);
    }
  }
});
