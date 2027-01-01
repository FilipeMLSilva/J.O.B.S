// The keeper with the real memory file: two windows on one folder, a window that dies, Stop in the middle, a move that fails.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { selfMatcher } from '../queue/identity.js';
import { test } from 'node:test';
import { buildQueue, type RunInput, type TicketInput } from '../queue/states.js';
import { lanes, nextTickets, NO_MEMORY, TRIES, type FlowInput, type Move } from './core.js';
import { Keeper, type Carried } from './keeper.js';
import { FileFlowStore, readMemory } from './store.js';

const NOW = Date.parse('2027-01-04T10:00:00Z');
const ticket = (key: string): TicketInput => ({ key, summary: `Title of ${key}`, status: 'To Do', assignee: 'ana', reporter: 'bob', priority: 'Medium', sprint: true });

/** A small world: starting a ticket gives it a run, as the real start does. */
function world(keys: string[], dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-flow-'))) {
  const w = { dir, now: NOW, on: true, runs: [] as RunInput[], made: [] as string[], lines: [] as string[], carry: undefined as ((m: Move) => Promise<Carried>) | undefined, quiet: {} as Record<string, number>, gapMs: 0, patience: 30 };
  const tickets = keys.map(ticket);
  const look = (): Omit<FlowInput, 'memory' | 'now'> => ({
    items: buildQueue({ now: w.now, me: { jira: 'ana', github: 'ana-gh' }, prs: [], tickets, runs: w.runs, decisions: [] }).items,
    tickets, me: selfMatcher({ jira: 'ana' }), mine: () => true, keyOf: (it) => it.ref.key, settings: { atOnce: 3, withPeople: 8, free: false },
  });
  const window = () =>
    new Keeper({
      on: () => w.on, look, store: new FileFlowStore(dir), patience: w.patience, trace: (l) => void w.lines.push(l), changed: () => undefined, now: () => w.now, quiet: (s) => w.quiet[s] ?? 0, gapMs: w.gapMs,
      carry: async (m) => {
        w.made.push(`${m.do} ${m.key}`);
        if (w.carry) return w.carry(m);
        w.runs.push({ key: m.key, title: m.key, status: 'running', stage: 'Research', assignee: 'ana' });
        return { ok: true };
      },
    });
  return { w, window, look, memory: () => new FileFlowStore(dir).load() };
}

test('it fills the places that are free and then waits', async () => {
  const { w, window, memory } = world(['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4', 'ABC-5']);
  const k = window();
  await k.look();
  assert.deepEqual(w.made, ['start ABC-1', 'start ABC-2', 'start ABC-3']);
  await k.look();
  assert.equal(w.made.length, 3, 'three move: nothing new');
  w.runs[0] = { ...w.runs[0]!, status: 'waiting', gate: 'decision' };
  await k.look();
  assert.deepEqual(w.made.slice(3), ['start ABC-4'], 'one waits for the person: its place goes to the next');
  assert.deepEqual(Object.keys((await memory()).taken).sort(), ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4']);
});

test('two windows on one folder make each move once', async () => {
  for (let round = 0; round < 10; round++) {
    const { w, window } = world(['ABC-1', 'ABC-2', 'ABC-3']);
    const ks = [window(), window(), window()];
    await Promise.all(ks.map((k) => k.look()));
    await Promise.all(ks.map((k) => k.look()));
    assert.deepEqual([...w.made].sort(), ['start ABC-1', 'start ABC-2', 'start ABC-3'], `round ${round}`);
  }
});

test('a move that waits for something does not hold the others, and is not made twice meanwhile', async () => {
  const { w, window, memory } = world(['ABC-1', 'ABC-2']);
  let let1!: (c: Carried) => void;
  const own = async (m: Move): Promise<Carried> => (w.runs.push({ key: m.key, title: m.key, status: 'running', stage: 'Research', assignee: 'ana' }), { ok: true });
  w.carry = (m) => (m.key === 'ABC-1' ? new Promise((r) => (let1 = r)) : own(m));
  const k = window();
  await k.look();
  assert.deepEqual(w.made, ['start ABC-1', 'start ABC-2']);
  w.now += 24 * 3_600_000; // long past the time of a second try
  await k.look();
  assert.deepEqual(w.made, ['start ABC-1', 'start ABC-2'], 'it is still under way');
  let1({ ok: false, why: 'Jira said no' });
  const said = async (): Promise<string | undefined> => Object.values((await memory()).tries).find((t) => t.why)?.why;
  for (let n = 0; n < 200 && !(await said()); n++) await new Promise((r) => setTimeout(r, 20)); // a busy PC writes it later
  assert.equal(await said(), 'Jira said no', 'its end is written down when it comes');
  await k.look();
  assert.equal(w.made.filter((x) => x === 'start ABC-1').length, 2);
});

test('a start that fails is tried three times, later each time, and the reason is kept for the screen', async () => {
  const { w, window, look, memory } = world(['ABC-1']);
  w.carry = async () => ({ ok: false, why: 'Jira refused the move' });
  const k = window();
  for (let n = 0; n < 8; n++) {
    await k.look();
    await k.look();
    w.now += 11 * 60_000;
  }
  assert.equal(w.made.length, TRIES);
  const mem = await memory();
  assert.equal(mem.tries['start:ABC-1']!.why, 'Jira refused the move');
  assert.deepEqual(nextTickets({ ...look(), memory: mem, now: w.now }).map((t) => t.hold), ['failed']);
});

test('a window that dies in the middle of a move has used a try, and the other window does not repeat it at once', async () => {
  const { w, window } = world(['ABC-1']);
  let alive = (): void => undefined;
  w.carry = () => new Promise<Carried>((r) => { alive = () => r({ ok: true }); });
  const dying = window().look();
  while (!w.made.length) await new Promise((r) => setTimeout(r, 5));
  const other = window();
  await other.look();
  assert.deepEqual(w.made, ['start ABC-1']);
  w.carry = undefined;
  w.now += 3 * 60_000;
  await other.look();
  assert.deepEqual(w.made, ['start ABC-1', 'start ABC-1'], 'two minutes later it is tried again');
  alive();
  await dying;
});

test('Stop between two moves: the rest is not made; and off means off', async () => {
  const { w, window } = world(['ABC-1', 'ABC-2', 'ABC-3']);
  w.carry = async () => { w.on = false; return { ok: true }; };
  const k = window();
  await k.look();
  assert.deepEqual(w.made, ['start ABC-1']);
  await k.look();
  assert.equal(w.made.length, 1);
});

test('a memory file that is damaged costs the tries, never the mode', async () => {
  for (const bad of ['', '{', '[]', '{"held":"x","tries":{"a":1,"b":{"n":"2"}},"taken":[3]}']) assert.deepEqual(readMemory(bad), NO_MEMORY);
  const { w, window, memory } = world(['ABC-1']);
  fs.mkdirSync(path.join(w.dir, 'flow'));
  fs.writeFileSync(path.join(w.dir, 'flow', 'memory.json'), '{"tries":');
  await window().look();
  assert.deepEqual(w.made, ['start ABC-1']);
  assert.equal((await memory()).tries['start:ABC-1']!.n, 1);
});

test('While Jira or the model wants quiet nothing is begun, and no try is used up', async () => {
  const { w, window, memory } = world(['ABC-1']);
  const k = window();
  w.quiet = { ai: 60_000 };
  for (let i = 0; i < 5; i++) await k.look();
  assert.deepEqual(w.made, []);
  assert.deepEqual((await memory()).tries, {});
  w.quiet = {};
  await k.look();
  assert.deepEqual(w.made, ['start ABC-1']);
});

test('A move that met a limit gives its try back, however often; one that failed by itself does not', async () => {
  const { w, window, memory } = world(['ABC-1']);
  w.patience = 20_000; // the end of each move is read below: a busy PC writes it later than 30 ms
  const k = window();
  w.carry = async () => ({ ok: false, why: 'HTTP 429: Jira asked J.O.B.S to slow down. It can be asked again at 10:05.' });
  for (let i = 0; i < 6; i++) await k.look();
  assert.equal(w.made.length, 6);
  assert.deepEqual((await memory()).tries, {});
  w.carry = async () => ({ ok: false, why: 'the ticket is locked' });
  await k.look();
  assert.equal(Object.values((await memory()).tries)[0]!.n, 1);
});

test('A chat the model slowed down goes on as often as it takes, and is never the person\'s problem', async () => {
  const { w, window, memory, look } = world(['ABC-1']);
  const k = window();
  w.runs.push({ key: 'ABC-1', title: 'ABC-1', status: 'running', stage: 'Development', assignee: 'ana', chatWait: { kind: 'idle', limited: true } });
  w.carry = async () => ({ ok: true });
  for (let i = 0; i < 8; i++) (await k.look(), (w.now += 11 * 60_000));
  assert.equal(w.made.length, 8);
  assert.equal(lanes({ ...look(), memory: await memory(), now: w.now })[0]!.state, 'run');
  w.runs[0] = { ...w.runs[0]!, chatWait: { kind: 'idle' } };
  for (let i = 0; i < 8; i++) (await k.look(), (w.now += 9 * 60_000));
  assert.equal(lanes({ ...look(), memory: await memory(), now: w.now })[0]!.state, 'need', 'a chat that just stops is still the person\'s after three tries');
});

test('Several tickets do not begin in the same second', async () => {
  const { w, window } = world(['ABC-1', 'ABC-2', 'ABC-3']);
  w.gapMs = 15_000;
  const k = window();
  await k.look();
  assert.equal(w.made.length, 1);
  w.now += 20_000;
  await k.look();
  assert.equal(w.made.length, 2);
});
