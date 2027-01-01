// Flow mode as a whole, with the real queue, the real memory file and the real page: what a person sees and what each button does.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { selfMatcher } from '../queue/identity.js';
import { test } from 'node:test';
import { ALL_SKIPPED, type SkipSettings } from '../autonomy/perGate.js';
import { buildQueue, type PrInput, type RunInput, type TicketInput } from '../queue/states.js';
import { renderTopLeft } from '../cockpit/render.js';
import type { TopBar } from '../cockpit/model.js';
import type { DecisionRecord } from '../rlcd/decisionLog.js';
import { TRIES, type Move } from './core.js';
import { decidedLine, FlowHost, flowSettings } from './host.js';
import type { Carried } from './keeper.js';
import { headline, renderFlow } from './render.js';
import { FileFlowStore } from './store.js';

const NOW = new Date(2027, 0, 4, 10, 0).getTime();
const ticket = (key: string, o: Partial<TicketInput> = {}): TicketInput => ({ key, summary: `Title of ${key}`, status: 'To Do', assignee: 'ana', reporter: 'bob', priority: 'Medium', sprint: true, ...o });
const pr = (number: number, key: string, o: Partial<PrInput> = {}): PrInput =>
  ({ repo: 'acme/widget-app', number, title: `[${key}] Title of ${key}`, author: 'ana-gh', headRef: `${key}-x`, draft: false, createdAt: new Date(NOW - 5 * 3_600_000).toISOString(), ci: 'passing', review: 'pending', merge: 'blocked', ...o });
const approved = (number: number, key: string): PrInput => pr(number, key, { review: 'approved', merge: 'clean', mergeStatus: 'clean', mergeable: true });
const run = (key: string, o: Partial<RunInput> = {}): RunInput => ({ key, title: `Title of ${key}`, status: 'running', stage: 'Development', assignee: 'ana', ...o });
const asks = { status: 'waiting', gate: 'decision' } as const;

function world(o: { tickets?: TicketInput[]; prs?: PrInput[]; runs?: RunInput[]; on?: boolean } = {}) {
  const w = {
    tickets: o.tickets ?? [], prs: o.prs ?? [], runs: o.runs ?? [], now: NOW, stopped: false, dev: true, fresh: true, skips: { ...ALL_SKIPPED } as SkipSettings,
    conf: { on: o.on ?? true } as Record<string, unknown>, moves: [] as string[], merges: [] as string[], loads: [] as string[], leftOut: {} as Record<string, number[]>, words: [] as string[], decisions: [] as DecisionRecord[],
    asked: 0,
    carry: async (_m: Move): Promise<Carried> => ({ ok: true }), merge: { ok: true, message: 'Merged.' },
  };
  const items = () => buildQueue({ now: w.now, me: { github: 'ana-gh', jira: 'ana' }, prs: w.prs, tickets: w.tickets, runs: w.runs, decisions: [] }).items;
  const host = new FlowHost({
    store: new FileFlowStore(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-flow-'))),
    get: (n) => w.conf[n], set: async (n, v) => void (w.conf[n] = v), skips: () => w.skips, stopped: () => w.stopped, dev: () => w.dev, asked: () => w.asked,
    queue: () => ({ items: items(), tickets: w.tickets, me: selfMatcher({ jira: 'ana' }), mine: () => true, keyOf: (i) => i.ref.key ?? /\b(ABC-\d+)\b/.exec(i.title)?.[1] }),
    fresh: () => w.fresh, rebuild: () => undefined, read: () => undefined,
    carry: async (m) => (w.moves.push(`${m.do} ${m.key}`), w.carry(m)),
    card: (id) => `<section class="decision">Question of ${id}</section>`, load: (id) => void w.loads.push(id), point: () => undefined,
    criteria: (k) => (k === 'ABC-1' ? [{ text: 'It works', done: true }, { text: 'It <says> so', done: false }] : undefined), did: () => ['Plan: 3 files'], leftOut: (k) => w.leftOut[k] ?? [],
    credits: () => 12.2, creditsToday: () => 40.1,
    mergeRow: (id) => ({ id, sha: 'abc123', title: 'Title', facts: 'approved, every check passed' }),
    merge: async (id, sha) => (w.merges.push(`${id}@${sha}`), w.merge),
    decisions: () => w.decisions, words: async (k, t) => void w.words.push(`${k}: ${t}`), trace: () => undefined, changed: () => undefined, now: () => w.now,
  });
  const ready = async (): Promise<FlowHost> => (host.run().dispose(), await new Promise((r) => setTimeout(r, 20)), host);
  return { w, ready };
}
const click = (html: string, act: string): string[] => [...html.matchAll(new RegExp(`data-act="${act}" data-data="([^"]*)"`, 'g'))].map((m) => m[1]!);

test('Flow opens with all the switches, is offered once in Dev, and closes when one goes off', async () => {
  const { w, ready } = world({ on: false });
  const h = await ready();
  assert.equal(h.offers(), true);
  w.skips.docs = false;
  assert.deepEqual([h.offers(), await h.enter(), h.shown()], [false, false, false]);
  w.skips.docs = true;
  assert.deepEqual([await h.enter(), h.shown(), h.working(), h.offers()], [true, true, true, false]);
  w.skips.pr = false;
  assert.equal(h.shown(), false, 'a switch goes off: Dev again');
  w.skips.pr = true;
  await h.leave();
  assert.deepEqual([h.shown(), h.offers()], [false, false], 'offered once, never again');
});

test('the editor refuses to save the setting: Flow is on all the same, it says so, and Dev is one click away', async () => {
  const { w, ready } = world({ on: false });
  const host = await ready();
  const ports = (host as unknown as { p: { set: (n: string, v: unknown) => Promise<void> } }).p;
  const write = ports.set;
  ports.set = async () => Promise.reject(new Error('the file has unsaved changes'));
  assert.equal(await host.enter(), true);
  assert.equal(w.conf['on'] === true, false);
  assert.equal(host.shown(), true);
  assert.equal(host.offers(), false);
  assert.match(renderFlow(host.view()), /could not be saved/);
  await host.leave();
  assert.equal(host.shown(), false);
  ports.set = write;
  await host.enter();
  assert.equal(w.conf['on'], true);
  w.conf['on'] = false; // another window went back to Dev
  assert.equal(host.shown(), false, 'a saved mode follows the setting again');
});

test('the offer, once answered, stays answered when the setting could not be written, and is written on the way out', async () => {
  const { w, ready } = world({ on: false });
  const host = await ready();
  const ports = (host as unknown as { p: { set: (n: string, v: unknown) => Promise<void> } }).p;
  const write = ports.set;
  ports.set = async (n, v) => (n === 'offered' ? Promise.reject(new Error('the file is being written')) : write(n, v));
  await host.enter();
  ports.set = write;
  await host.leave();
  assert.deepEqual([host.shown(), host.offers(), w.conf['offered']], [false, false, true]);
});

test('the third button says which switches are off, and is the one pressed while Flow is on', () => {
  const top = (flow: NonNullable<TopBar['flow']>): string => renderTopLeft({ mode: 'dev', sidecar: 'up', autonomous: true, unread: 0, version: '1', flow });
  assert.match(top({ on: false, open: false, missing: ['Planning', 'Documentation'] }), /data-data="flow"[^>]* disabled[^>]*Off now: Planning, Documentation/);
  assert.match(top({ on: false, open: true, missing: [] }), /class="fm" data-act="mode" data-data="flow" aria-pressed="false" title/);
  const on = top({ on: true, open: true, missing: [] });
  assert.match(on, /data-data="dev" aria-pressed="false"/);
  assert.equal(on.match(/aria-pressed="true"/g)?.length, 1);
});

test('the top says what the person needs to know: a question, a merge, or that nothing needs them', async () => {
  const { w, ready } = world({ runs: [run('ABC-1'), run('ABC-2', asks)], prs: [approved(9, 'ABC-9')] });
  const h = await ready();
  assert.deepEqual(headline(h.view()), { big: 'One question for you', small: '1 ticket moves by itself' });
  w.runs = [run('ABC-1')];
  assert.equal(headline(h.view()).big, 'One pull request to merge');
  w.prs = [pr(9, 'ABC-9')];
  assert.deepEqual(headline(h.view()), { big: 'Nothing needs you', small: '1 ticket moves by itself, 1 with reviewers' });
  w.asked = 1;
  assert.equal(headline(h.view()).big, 'One question for you', 'a question above the page is one too');
  w.asked = 0;
  w.stopped = true;
  assert.equal(headline(h.view()).big, 'Everything is stopped');
  assert.deepEqual([h.shown(), h.working()], [true, false], 'the page stays, nothing moves');
});

test('the question on screen stays there when another ticket asks: nothing under the pointer changes place', async () => {
  const { w, ready } = world({ runs: [run('ABC-7', asks)] });
  const h = await ready();
  assert.equal(h.view().ask!.lane.key, 'ABC-7');
  w.runs = [run('ABC-2', asks), run('ABC-7', asks)];
  assert.deepEqual([h.view().ask!.lane.key, h.view().ask!.of], ['ABC-7', 2]);
  w.runs = [run('ABC-2', asks), run('ABC-7')];
  assert.equal(h.view().ask!.lane.key, 'ABC-2');
  assert.equal(w.loads.length, 2, 'each question loads what its card needs, once');
});

test('after three failed tries the card says the reason, and Try again starts them over', async () => {
  const { w, ready } = world({ prs: [pr(4, 'ABC-4', { ci: 'failing', failingChecks: ['build'] })] });
  const h = await ready();
  w.carry = async () => ({ ok: false, why: 'the chat did not take it' });
  for (let n = 0; n < TRIES; n++) (await h.keeper.look(), (w.now += 3_600_000));
  assert.deepEqual(w.moves, ['fix ABC-4', 'fix ABC-4', 'fix ABC-4']);
  await h.keeper.look();
  const html = renderFlow(h.view());
  assert.match(html, /3 tries failed/);
  assert.match(html, /The last one: the chat did not take it/);
  w.carry = async () => ({ ok: true });
  assert.equal(await h.act('flow-retry', click(html, 'flow-retry')[0]), true);
  await h.keeper.look();
  assert.equal(w.moves.length, TRIES + 1);
});

test('a merge happens on a click only, at the commit the page showed, and a pull request that changed is not merged', async () => {
  const { w, ready } = world({ prs: [approved(9, 'ABC-9'), approved(8, 'ABC-8')] });
  const h = await ready();
  for (let n = 0; n < 5; n++) (await h.keeper.look(), (w.now += 3_600_000));
  assert.deepEqual([w.merges, w.moves], [[], []], 'left alone for hours: nothing merges');
  w.now = NOW;
  const all = click(renderFlow(h.view()), 'flow-merge')[0]!;
  w.prs = [approved(9, 'ABC-9'), pr(8, 'ABC-8', { ci: 'failing' })];
  await h.act('flow-merge', all);
  assert.deepEqual(w.merges, ['acme/widget-app#9@abc123']);
  const v = h.view();
  assert.match(v.message!, /changed since the page showed it/);
  assert.deepEqual(v.merged.map((m) => [m.key, m.at, m.credits]), [['ABC-9', '10:00', 12.2]]);
});

test('"Not now" keeps a ticket in the list and out of the way; "Take it" gives it back', async () => {
  const { w, ready } = world({ tickets: [ticket('ABC-1'), ticket('ABC-2')] });
  const h = await ready();
  w.stopped = true; // only the list is looked at here
  await h.act('flow-hold', 'ABC-1');
  assert.deepEqual(h.view().next.map((n) => [n.key, n.hold]), [['ABC-2', undefined], ['ABC-1', 'held']]);
  assert.match(renderFlow(h.view()), /data-act="flow-take" data-data="ABC-1"/);
  w.stopped = false;
  await h.keeper.look();
  assert.deepEqual(w.moves, ['start ABC-2']);
  w.now += 20_000; // the next one a look later: they do not all begin in the same second
  await h.act('flow-take', 'ABC-1');
  await h.keeper.look();
  assert.ok(w.moves.includes('start ABC-1'));
});

test('nothing starts on an old read: the screen says it, and what runs is still shown', async () => {
  const { w, ready } = world({ tickets: [ticket('ABC-1')], runs: [run('ABC-2')] });
  const h = await ready();
  w.fresh = false;
  await h.keeper.look();
  assert.deepEqual(w.moves, []);
  assert.match(h.view().paused!, /did not answer/);
  assert.equal(h.view().lanes.length, 1);
});

test('the settings on the page: one to five at a time, and the tickets nobody has', async () => {
  const { w, ready } = world();
  const h = await ready();
  for (const [give, want] of [['4', 4], ['99', 5], ['0', 3], ['x', 3]] as const) {
    await h.act('flow-at-once', give);
    assert.equal(w.conf.atOnce, want, give);
  }
  await h.act('flow-free', undefined);
  assert.equal(w.conf.unassigned, true);
  assert.deepEqual(flowSettings(() => 'three'), { atOnce: 3, withPeople: 8, free: false });
});

test('what it decided is in words, and Change opens the ticket\'s chat with them', async () => {
  const d: DecisionRecord = { v: 1, at: new Date(NOW).toISOString(), key: 'ABC-1', step: 'validation', kind: 'decision', gateId: 'g', runId: 'r', context: '', question: 'Which  file name?', select: 'one', options: [{ id: 'a', label: 'Keep the old one' }, { id: 'b', label: 'A new one' }], chosen: ['a'], tookRecommended: true, by: 'agent', via: 'the agent', waitedMs: 1 };
  assert.deepEqual(decidedLine(d), { id: `${d.at}|ABC-1`, key: 'ABC-1', what: 'Keep the old one', why: 'Which file name?' });
  const { w, ready } = world();
  w.decisions = [d, { ...d, key: 'ABC-2', by: 'person' }];
  const h = await ready();
  assert.deepEqual(h.view().decided.map((x) => x.key), ['ABC-1'], 'the person\'s own are not "by itself"');
  await h.act('flow-change', click(renderFlow(h.view()), 'flow-change')[0]);
  assert.match(w.words[0]!, /^ABC-1: You decided this by yourself: "Keep the old one"/);
});

test('the merge card says how many criteria nothing proved: the person decides there', async () => {
  const { ready } = world({ prs: [approved(7, 'ABC-1')] });
  const html = renderFlow((await ready()).view());
  assert.match(html, /approved, every check passed · 1 of 2 criteria not proved/);
});

test('a step the person left out is never shown as done, and the merge card says so', async () => {
  const { w, ready } = world({ prs: [approved(7, 'ABC-1'), approved(8, 'ABC-2')] });
  const h = await ready();
  const count = (html: string, cls: string): number => html.split(`class="nn ${cls}`).length - 1;
  const before = count(renderFlow(h.view()), 'done');
  w.leftOut = { 'ABC-1': [4, 5] };
  const html = renderFlow(h.view());
  assert.deepEqual([count(html, 'out'), count(html, 'done')], [2, before - 2]);
  assert.match(html, /title="Tests is left out in your flow"/);
  assert.match(html, /Left out: Tests, Self-Review/);
  assert.equal(html.split('without Tests, Self-Review').length - 1, 1, 'only on the card of the ticket it is true for');
});

test('a line opens its ticket beside the board, and closes again; text from a ticket is never markup', async () => {
  const { w, ready } = world({ runs: [run('ABC-1', { title: '<img src=x onerror=alert(1)>' })] });
  const h = await ready();
  await h.act('flow-lane', 'ABC-1');
  const html = renderFlow(h.view());
  assert.match(html, /class="fl-pane"/);
  assert.match(html, /1 of 2 criteria proved/);
  assert.match(html, /It &lt;says&gt; so/);
  assert.ok(!html.includes('<img'));
  await h.act('flow-lane', '');
  assert.equal(h.view().pane, undefined);
  w.runs = [];
  assert.match(renderFlow(h.view()), /No ticket is under way/);
});

test('an act that is not Flow\'s is left to the cockpit', async () => {
  const h = await world().ready();
  assert.equal(await h.act('chat-open', undefined), false);
});
