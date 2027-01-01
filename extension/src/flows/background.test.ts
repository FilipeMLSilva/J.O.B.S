import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { ALIVE_MS, alive, backgroundKeeper, backgroundLoop, beat, configFile, dropConfig, gone, holdWithoutEditor, readConfig, writeConfig, type Work } from './background.js';
import { stepDef } from './steps.js';

/** A PC where time goes on only when the process sleeps; `at` does something at a given sleep. */
async function pc(at: Record<number, (storage: string) => Promise<unknown>> = {}, over: Partial<Work> = {}) {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'flows-bg-'));
  const script = path.join(storage, 'background.js');
  const w = { storage, script, now: 1_800_000_000_000, ticks: [] as number[], events: 0, logs: [] as string[], sleeps: 0, open: [] as string[] };
  await writeConfig(storage, { script, settings: {} });
  const go = (): Promise<string> =>
    backgroundLoop({
      storage, script, now: () => w.now, log: (l) => void w.logs.push(l),
      open: async () => {
        w.open.push(`open ${w.sleeps}`);
        return {
          news: async () => [{ use: 'on.ticket-assigned', given: { ticket: 'ABC-1', title: '' } }],
          close: async () => void w.open.push(`close ${w.sleeps}`),
          runner: { tick: async () => void w.ticks.push(w.sleeps), listens: async () => true, onEvent: async () => void w.events++, idle: async () => undefined },
          ...over,
        };
      },
      sleep: async (ms) => {
        w.now += ms;
        w.sleeps++;
        await at[w.sleeps]?.(storage);
        if (w.sleeps > 30) await dropConfig(storage);
      },
    });
  return { w, go };
}

test('it looks again and again until the switch goes off, and leaves no sign of life behind', async () => {
  const { w, go } = await pc({ 3: dropConfig });
  assert.equal(await go(), 'it was switched off');
  assert.deepEqual(w.ticks, [0, 1, 2]);
  assert.equal(w.events, 1, 'the lists are read every few minutes, not at every look');
  assert.equal(await alive(w.storage, 'background', w.now), undefined);
});

test('while VS Code is open it stands back, and goes on when the last window is gone', async () => {
  const x = await pc({ 1: (s) => beat(s, 'window', x.w.now), 4: (s) => gone(s, 'window'), 6: dropConfig });
  await x.go();
  assert.deepEqual(x.w.ticks, [0, 4, 5]);
  assert.deepEqual(x.w.open, ['open 0', 'close 1', 'open 4', 'close 6'], 'nothing of it is running beside an open window');
});

test('a window that died without a word does not hold it for ever', async () => {
  const x = await pc({ 1: (s) => beat(s, 'window', x.w.now), 8: dropConfig });
  await x.go();
  assert.ok(x.w.ticks.length > 2 && x.w.ticks.at(-1) === 7, String(x.w.ticks));
  assert.ok(x.w.ticks.length < 7, 'it waited while the window could still be there');
});

test('one per PC, and a newer J.O.B.S takes its place', async () => {
  const a = await pc();
  await fs.writeFile(path.join(a.w.storage, 'flows', 'background.alive'), JSON.stringify({ at: a.w.now - ALIVE_MS / 2, pid: process.pid + 1 }));
  assert.equal(await a.go(), 'another one is at work');
  assert.deepEqual(a.w.ticks, []);
  assert.equal(await alive(a.w.storage, 'background', a.w.now), process.pid + 1, 'the sign of the other one stays');
  const b = await pc({ 1: (s) => writeConfig(s, { script: path.join(s, 'newer', 'background.js'), settings: {} }) });
  assert.equal(await b.go(), 'another version took its place');
});

test('a look that fails is one look lost', async () => {
  const x = await pc({ 3: dropConfig }, { news: async () => Promise.reject(new Error('GitHub did not answer')) });
  assert.equal(await x.go(), 'it was switched off');
  assert.deepEqual(x.w.logs, ['GitHub did not answer']);
  assert.equal(x.w.ticks.length, 3);
});

test('a damaged settings file is the same as none: it ends, it does not guess', async () => {
  const x = await pc();
  await fs.writeFile(configFile(x.w.storage), '{"script":');
  assert.equal(await x.go(), 'it was switched off');
});

test('what uses a model waits for VS Code; what is free does not', () => {
  assert.match(holdWithoutEditor(stepDef('do.review-draft')!)!, /VS Code is open/);
  for (const id of ['get.my-work', 'get.standup', 'tell.notify', 'ask.go-on']) assert.equal(holdWithoutEditor(stepDef(id)!), undefined, id);
});

test('the window keeps it there while a flow is on, and takes all of it away after', async () => {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'flows-keep-'));
  const did: string[] = [];
  const now = 1_800_000_000_000;
  let wanted = false;
  let repo = 'a/b';
  const keep = backgroundKeeper({ storage, wanted: async () => wanted, config: () => ({ script: 's.js', settings: { 'jobs.repo': repo } }), start: () => void did.push('start'), signIn: async (on) => void did.push(`sign-in ${on}`), now: () => now });
  await keep();
  assert.deepEqual(did, [], 'no flow is on: the system is not touched');
  wanted = true;
  await keep();
  assert.deepEqual(did.splice(0), ['sign-in true', 'start']);
  await beat(storage, 'background', now);
  await Promise.all([keep(), keep()]);
  assert.deepEqual(did, [], 'it is there: nothing to do');
  repo = 'a/c';
  await keep();
  assert.deepEqual(did.splice(0), ['sign-in true']);
  assert.equal((await readConfig(storage))!.settings['jobs.repo'], 'a/c');
  await gone(storage, 'background');
  await keep();
  assert.deepEqual(did.splice(0), ['start'], 'it died: it starts again');
  wanted = false;
  await keep();
  await keep();
  assert.deepEqual(did, ['sign-in false']);
  assert.equal(await readConfig(storage), undefined);
});

test('a window that finds what an earlier one left takes it away when no flow is on', async () => {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'flows-keep-'));
  await writeConfig(storage, { script: 's.js', settings: {} });
  const did: boolean[] = [];
  await backgroundKeeper({ storage, wanted: async () => false, config: () => ({ script: '', settings: {} }), start: () => assert.fail(), signIn: async (on) => void did.push(on), now: () => 1 })();
  assert.deepEqual(did, [false]);
  assert.equal(await readConfig(storage), undefined);
});
