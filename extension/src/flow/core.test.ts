// Flow mode: what is ready, what a ticket's line shows and what is done next. The queue is the real one (buildQueue), so a state this file misreads fails here.
import assert from 'node:assert/strict';
import { selfMatcher } from '../queue/identity.js';
import { test } from 'node:test';
import { ALL_SKIPPED, NONE_SKIPPED } from '../autonomy/perGate.js';
import { buildQueue, type PrInput, type RunInput, type TicketInput } from '../queue/states.js';
import { flowOpen, hold, lanes, moveId, nextMoves, nextTickets, reviewLanes, ROUNDS, NO_MEMORY, noteTry, pausedBecause, plainTitle, PLACES, placesLeftOut, retry, settle, TRIES, type FlowInput, type FlowMemory } from './core.js';

const NOW = Date.parse('2027-01-04T10:00:00Z');
const ago = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();
const ticket = (key: string, o: Partial<TicketInput> = {}): TicketInput => ({ key, summary: `Title of ${key}`, status: 'To Do', assignee: 'ana', reporter: 'bob', created: ago(200), priority: 'Medium', priorityPos: 2, priorityCount: 5, sprint: true, ...o });
const pr = (number: number, key: string, o: Partial<PrInput> = {}): PrInput =>
  ({ repo: 'acme/widget-app', number, title: `[${key}] Title of ${key}`, author: 'ana-gh', headRef: `${key}-x`, draft: false, createdAt: ago(5), ci: 'passing', review: 'pending', merge: 'blocked', ...o });

function input(o: { tickets?: TicketInput[]; prs?: PrInput[]; runs?: RunInput[]; memory?: FlowMemory; settings?: Partial<FlowInput['settings']>; now?: number; me?: FlowInput['me'] } = {}): FlowInput {
  const q = buildQueue({ now: NOW, me: { github: 'ana-gh', jira: 'ana' }, prs: o.prs ?? [], tickets: o.tickets ?? [], runs: o.runs ?? [], decisions: [] });
  const key = (t: string): string | undefined => /\b(ABC-\d+)\b/.exec(t)?.[1];
  return {
    items: q.items, tickets: o.tickets ?? [], me: 'me' in o ? o.me : selfMatcher({ jira: 'ana', aliases: ['Ana Silva'] }), mine: (it) => it.kind !== 'pr' || it.person === 'ana-gh', keyOf: (it) => it.ref.key ?? key(it.title),
    memory: o.memory ?? NO_MEMORY, settings: { atOnce: 3, withPeople: 8, free: false, ...o.settings }, now: o.now ?? NOW,
  };
}
const doing = (i: FlowInput): string[] => nextMoves(i).map((m) => `${m.do} ${m.key}`);

test('Flow opens with every switch on, and says which ones are missing', () => {
  assert.deepEqual(flowOpen(ALL_SKIPPED), { open: true, missing: [] });
  assert.deepEqual(flowOpen({ ...ALL_SKIPPED, docs: false }), { open: false, missing: ['Documentation'] });
  assert.equal(flowOpen(NONE_SKIPPED).missing.length, 8);
});

test('it takes the person\'s own ready tickets, what is in progress first, then by priority', () => {
  const i = input({ tickets: [ticket('ABC-1'), ticket('ABC-2', { priorityPos: 0, priority: 'Highest' }), ticket('ABC-3', { status: 'In Progress' }), ticket('ABC-4', { sprint: false }), ticket('ABC-5', { assignee: 'carol' }), ticket('ABC-6', { assignee: null, ready: true, sprint: false })] });
  assert.deepEqual(nextTickets(i).map((n) => n.key), ['ABC-3', 'ABC-2', 'ABC-1']);
  assert.equal(nextTickets(i)[1]!.why, 'Highest, yours, in the sprint');
  assert.deepEqual(doing(i), ['start ABC-3', 'start ABC-2', 'start ABC-1']);
});

test('a ticket nobody has is taken only when that is switched on and the product owner marked it ready, and is assigned first', () => {
  const tickets = [ticket('ABC-6', { assignee: null, ready: true, sprint: false }), ticket('ABC-7', { assignee: null })];
  assert.deepEqual(nextTickets(input({ tickets })), []);
  const on = nextTickets(input({ tickets, settings: { free: true } }));
  assert.deepEqual(on.map((n) => [n.key, n.free]), [['ABC-6', true]]);
});

test('a ticket assigned under another of the person\'s names is theirs too, as in the queue', () => {
  const i = input({ tickets: [ticket('ABC-1', { assignee: 'Ana Silva' }), ticket('ABC-2', { assignee: 'Ana Costa' })] });
  assert.deepEqual(nextTickets(i).map((n) => n.key), ['ABC-1']);
});

test('a title goes without the key that stands beside it, and only without that one', () => {
  for (const t of ['[ABC-1] Use fetch', 'ABC-1: Use fetch', 'abc-1 - Use fetch', 'ABC-1 Use fetch']) assert.equal(plainTitle(t, 'ABC-1'), 'Use fetch', t);
  for (const t of ['[ABC-2] Use fetch', 'Use fetch of ABC-1', '[ABC-1]', 'UTF-8 names']) assert.equal(plainTitle(t, 'ABC-1'), t);
});

const order = (it: { lifecycleId?: string; kind: string; id: string }): string | undefined => it.lifecycleId ?? (it.kind === 'decision' ? it.id : undefined);

test('a ticket just picked up shows at once and takes its place; when nothing came of it, it is begun again', () => {
  const tickets = [ticket('ABC-1'), ticket('ABC-2'), ticket('ABC-3')];
  const one = { tickets, settings: { atOnce: 1 } };
  const first = nextMoves(input(one))[0]!;
  assert.equal(first.key, 'ABC-1');
  const memory = noteTry(noteTry(NO_MEMORY, first, NOW), first, NOW, { ok: true });
  const began = [ticket('ABC-1', { chat: true }), ticket('ABC-2'), ticket('ABC-3')]; // its chat is open, no run is on record yet
  const now = input({ ...one, tickets: began, memory, now: NOW + 60_000 });
  assert.deepEqual(lanes(now).map((l) => [l.key, l.at, l.state, l.caption]), [['ABC-1', 0, 'run', 'Picks it up']]);
  assert.deepEqual(nextMoves(now), [], 'one at a time: the next one waits');
  assert.ok(!nextTickets(now).some((n) => n.key === 'ABC-1'), 'and it is not in the list of what comes next');
  assert.ok(settle(now).tries['start:ABC-1'], 'the try is kept until there is work to see');
  const later = input({ ...one, tickets: began, memory, now: NOW + 11 * 60_000 });
  assert.deepEqual(lanes(later), []);
  assert.deepEqual(nextMoves(later).map((m) => `${m.do} ${m.key}`), ['start ABC-1'], 'ten minutes and no work: again');
  const failed = noteTry(memory, first, NOW, { ok: false, why: 'the chat did not take it' });
  assert.deepEqual(lanes(input({ ...one, memory: failed, now: NOW + 1000 })), [], 'a start that failed has no line');
});

test('what Jira should say already is moved first, and the pull request shows its real state only after it', () => {
  const prs = [pr(7, 'ABC-1', { review: 'approved', merge: 'clean', mergeStatus: 'clean', mergeable: true })];
  const tickets = [ticket('ABC-1', { status: 'In Progress' }), ticket('ABC-2')];
  const waits = { ...input({ tickets, prs }), order };
  const q = buildQueue({ now: NOW, me: { github: 'ana-gh', jira: 'ana' }, prs, tickets, runs: [], decisions: [{ id: 'offer-review:ABC-1:widget-app#7', key: 'ABC-1', text: 'Move it', kind: 'offer-review', pr: 'acme/widget-app#7', at: NOW }] });
  const i = { ...waits, items: q.items };
  assert.deepEqual(nextMoves(i).map((m) => m.do), ['order', 'start'], 'the move in Jira, then the next ticket');
  assert.deepEqual(lanes(i).map((l) => [l.key, l.state]), [['ABC-1', 'run']], 'it is not yet offered to merge');
  assert.deepEqual(lanes({ ...waits }).map((l) => [l.key, l.state]), [['ABC-1', 'merge']], 'and then it is');
  const m = nextMoves(i)[0]!;
  const failed = [0, 1, 2].reduce((mem) => noteTry(mem, m, NOW, undefined), NO_MEMORY);
  assert.deepEqual(lanes({ ...i, memory: failed }).map((l) => [l.state, l.caption]), [['need', '3 tries failed']], 'Jira refused three times: the person is told');
  assert.ok(!nextMoves({ ...i, memory: failed }).some((x) => x.do === 'order'));
});

test('a move in Jira without a pull request has no line of its own, until it failed three times', () => {
  const tickets = [ticket('ABC-1', { status: 'To Do', branches: [{ repo: 'acme/widget-app', branch: 'ABC-1-x', ahead: 2, author: 'ana-gh' }] })];
  const q = buildQueue({ now: NOW, me: { jira: 'ana' }, prs: [], tickets, runs: [], decisions: [{ id: 'order-start:ABC-1', key: 'ABC-1', text: 'Move it', kind: 'order-start', at: NOW }] });
  const i: FlowInput = { ...input({ tickets }), items: q.items, order };
  const m = nextMoves(i).find((x) => x.do === 'order')!;
  assert.equal(m.key, 'ABC-1');
  assert.deepEqual(lanes(i), []);
  const failed = [0, 1, 2].reduce((mem) => noteTry(mem, m, NOW), NO_MEMORY);
  assert.equal(lanes({ ...i, memory: failed }).length, 1);
  assert.equal(Object.keys(settle({ ...i, memory: failed }).tries).length, 1, 'its tries are kept while the order waits');
});

test('work somebody began by hand is left alone: a chat, or a branch with changes', () => {
  const tickets = [ticket('ABC-1', { status: 'In Progress', chat: true }), ticket('ABC-2', { status: 'In Progress', branches: [{ repo: 'acme/widget-app', branch: 'ABC-2-x', ahead: 2, author: 'ana-gh' }] })];
  assert.deepEqual(doing(input({ tickets })), []);
});

test('without the person\'s Jira user nothing is taken, and the screen can say why', () => {
  const i = input({ tickets: [ticket('ABC-1')], me: undefined });
  assert.deepEqual(doing(i), []);
  assert.match(pausedBecause(i)!, /Jira user/);
});

test('a ticket that waits for the person takes no place: the others go on', () => {
  const runs: RunInput[] = [
    { key: 'ABC-10', title: 'Waits', status: 'waiting', gate: 'decision', stage: 'Development', assignee: 'ana' },
    { key: 'ABC-11', title: 'Runs', status: 'running', stage: 'Tests', assignee: 'ana' },
  ];
  const i = input({ runs, tickets: [ticket('ABC-1'), ticket('ABC-2'), ticket('ABC-3'), ticket('ABC-10'), ticket('ABC-11')] });
  const ls = lanes(i);
  assert.deepEqual(ls.map((l) => [l.key, l.state, PLACES[l.at]]), [['ABC-10', 'need', 'Develop'], ['ABC-11', 'run', 'Tests']]);
  assert.deepEqual(doing(i), ['start ABC-1', 'start ABC-2'], 'three at a time, one moves, so two more');
  assert.deepEqual(doing({ ...i, settings: { ...i.settings, atOnce: 1 } }), []);
});

test('the person\'s own pull request is repaired without asking; somebody else\'s is not touched', () => {
  const i = input({ prs: [pr(1, 'ABC-20', { ci: 'failing' }), pr(2, 'ABC-21', { ci: 'failing', author: 'carol-gh' })] });
  assert.deepEqual(lanes(i).map((l) => [l.key, l.state]), [['ABC-20', 'run']]);
  assert.deepEqual(doing(i), ['fix ABC-20']);
});

test('three tries, each later than the one before, and then it is the person\'s', () => {
  const at = (memory: FlowMemory, now: number): FlowInput => input({ prs: [pr(1, 'ABC-20', { ci: 'failing' })], memory, now });
  let mem = NO_MEMORY;
  let now = NOW;
  for (let n = 1; n <= TRIES; n++) {
    const m = nextMoves(at(mem, now))[0]!;
    assert.equal(m.do, 'fix', `try ${n}`);
    mem = noteTry(mem, m, now);
    assert.deepEqual(nextMoves(at(mem, now + 1000)), [], 'not twice in a row');
    now += 11 * 60_000;
  }
  const over = at(mem, now);
  assert.deepEqual(nextMoves(over), []);
  assert.deepEqual(lanes(over).map((l) => [l.state, l.caption]), [['need', '3 tries failed']]);
  assert.deepEqual(nextMoves(at(retry(mem, 'ABC-20'), now)).map((x) => x.do), ['fix'], 'the person can give it three more');
});

test('a ready pull request waits for the person\'s merge and nothing merges it', () => {
  const i = input({ prs: [pr(3, 'ABC-30', { review: 'approved', merge: 'clean' })] });
  assert.deepEqual(lanes(i).map((l) => [l.key, l.state, PLACES[l.at], l.pr]), [['ABC-30', 'merge', 'Merge', '#3']]);
  assert.deepEqual(nextMoves(i), []);
});

test('no new ticket while the reviewers have enough', () => {
  const i = input({ tickets: [ticket('ABC-1')], prs: [pr(1, 'ABC-20'), pr(2, 'ABC-21')], settings: { withPeople: 2 } });
  assert.equal(lanes(i).filter((l) => l.state === 'people').length, 2);
  assert.deepEqual(doing(i), []);
  assert.match(pausedBecause(i)!, /2 pull requests wait for people/);
});

test('"not now" holds a ticket, "take it" gives it back with its tries forgotten', () => {
  const tickets = [ticket('ABC-1'), ticket('ABC-2')];
  let mem = hold(NO_MEMORY, 'abc-1', true);
  assert.deepEqual(nextTickets(input({ tickets, memory: mem })).map((n) => [n.key, n.hold]), [['ABC-2', undefined], ['ABC-1', 'held']]);
  assert.deepEqual(doing(input({ tickets, memory: mem })), ['start ABC-2']);
  for (let n = 0; n < TRIES; n++) mem = noteTry(mem, { do: 'start', key: 'ABC-1' }, NOW);
  mem = hold(mem, 'ABC-1', false);
  assert.deepEqual(doing(input({ tickets, memory: mem })), ['start ABC-1', 'start ABC-2']);
});

test('three starts that failed are said, not tried for ever', () => {
  let mem = NO_MEMORY;
  for (let n = 0; n < TRIES; n++) mem = noteTry(noteTry(mem, { do: 'start', key: 'ABC-1' }, NOW), { do: 'start', key: 'ABC-1' }, NOW, { ok: false, why: 'Jira refused the move' });
  const i = input({ tickets: [ticket('ABC-1')], memory: mem, now: NOW + 86_400_000 });
  assert.deepEqual(nextTickets(i).map((n) => n.hold), ['failed']);
  assert.equal(mem.tries[moveId({ do: 'start', key: 'ABC-1' })]!.why, 'Jira refused the move');
  assert.deepEqual(doing(i), []);
});

test('what is over is forgotten: the started ticket, the repaired pull request, the ticket that left', () => {
  const late = NOW + 3_600_000;
  const mem: FlowMemory = { held: ['ABC-99'], taken: { 'ABC-1': NOW, 'ABC-99': NOW }, tries: { 'start:ABC-1': { n: 1, at: NOW, why: '' }, 'fix:ABC-20:acme/widget-app#1': { n: 2, at: NOW, why: '' }, 'start:ABC-99': { n: 3, at: NOW, why: '' } }, merged: [{ key: 'ABC-5', title: 'Old', at: NOW - 48 * 3_600_000 }] };
  const out = settle(input({ tickets: [ticket('ABC-1')], runs: [{ key: 'ABC-1', title: 'Runs', status: 'running', stage: 'Research', assignee: 'ana' }], prs: [pr(1, 'ABC-20')], memory: mem, now: late }));
  assert.deepEqual(out, { held: [], taken: { 'ABC-1': NOW }, tries: {}, merged: [] });
  const still = settle(input({ prs: [pr(1, 'ABC-20', { ci: 'failing' })], memory: mem, now: late }));
  assert.equal(still.tries['fix:ABC-20:acme/widget-app#1']!.n, 2, 'a check that fails again after a repair is the next try');
});

test('a blocked pull request: conflicts and a branch behind its base are solved, a label is the person\'s', () => {
  const i = input({ prs: [pr(1, 'ABC-20', { merge: 'conflicts' }), pr(2, 'ABC-21', { merge: 'behind', review: 'approved' }), pr(3, 'ABC-22', { labels: ['blocked'] }), pr(4, 'ABC-23', { review: 'changes_requested', changesRequestedAt: ago(1) })] });
  assert.deepEqual(doing(i).sort(), ['address ABC-23', 'conflicts ABC-20', 'update ABC-21']);
  assert.deepEqual(lanes(i).filter((l) => l.state === 'need').map((l) => [l.key, l.caption]), [['ABC-22', 'Blocked: it carries a blocked label']]);
});

test('a ticket whose pull request J.O.B.S just opened is not begun again while GitHub does not list it yet', () => {
  const tickets = [ticket('ABC-1', { chat: true })];
  const memory = { ...NO_MEMORY, taken: { 'ABC-1': NOW - 600_000 } };
  assert.deepEqual(doing(input({ tickets, memory })), ['start ABC-1'], 'without that it would be');
  const gave = { ...input({ tickets, memory }), delivered: (k: string) => (k === 'ABC-1' ? NOW - 5000 : undefined) };
  assert.deepEqual(doing(gave), []);
  assert.deepEqual(lanes(gave).map((l) => [l.key, l.at, l.state, l.caption]), [['ABC-1', 8, 'run', 'The pull request is open']]);
  const closed = { ...gave, now: NOW + 20 * 60_000 };
  assert.deepEqual([lanes(closed), nextTickets(closed), doing(closed)], [[], [], []], 'somebody closed it: what comes next is theirs to say');
});

test('the steps a ticket went without come from its newest run that wrote its steps down', () => {
  const steps = (...ids: string[]) => ids.map((id) => ({ id }));
  const all = ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr'];
  const names = (runs: Parameters<typeof placesLeftOut>[0]) => placesLeftOut(runs).map((n) => PLACES[n]);
  assert.deepEqual(names([]), []);
  assert.deepEqual(names([{ startedAt: 1 }]), [], 'a record with no steps says nothing');
  assert.deepEqual(names([{ startedAt: 1, steps: steps(...all) }]), []);
  const short = { startedAt: 2, steps: steps(...all.filter((s) => s !== 'docs' && s !== 'tests')) };
  assert.deepEqual(names([{ startedAt: 1, steps: steps(...all) }, short, { startedAt: 3 }]), ['Tests', 'Docs']);
  assert.deepEqual(names([short, { startedAt: 4, steps: steps(...all) }]), [], 'run again with everything: nothing is left out');
});

const other = (n: number, key: string, o: Partial<PrInput> = {}): PrInput => pr(n, key, { author: 'carol-gh', ...o });
const reviewing = (prs: PrInput[], memory: FlowMemory = NO_MEMORY, now = NOW): FlowInput => ({ ...input({ prs, memory, now }), reviews: (it) => prs.some((p) => p.number === it.ref.number && p.ci === 'passing') });

test('the reviews others wait for are begun by themselves, two at a time, and only once the checks passed', () => {
  const prs = [other(1, 'ABC-40'), other(2, 'ABC-41'), other(3, 'ABC-42'), other(4, 'ABC-43', { ci: 'failing' }), other(5, 'ABC-44', { draft: true }), pr(6, 'ABC-45')];
  assert.deepEqual(doing(input({ prs })), [], 'not without a way to review');
  const i = reviewing(prs);
  assert.deepEqual(reviewLanes(i).map((l) => [l.pr, l.state]), [['#1', 'run'], ['#2', 'run'], ['#3', 'run']]);
  assert.equal(doing(i).filter((m) => m.startsWith('review')).length, 2);
  assert.ok(!lanes(i).some((l) => l.review), 'a review is no line of a ticket');
  const mem = noteTry(NO_MEMORY, nextMoves(i)[0]!, NOW);
  assert.equal(doing(reviewing(prs, mem, NOW + 60_000)).length, 1, 'the one under way keeps its place');
});

test('the pull requests of one ticket are one review', () => {
  assert.equal(doing(reviewing([other(1, 'ABC-40'), other(2, 'ABC-40')])).length, 1);
});

test('a review that is read is over; new commits bring another round, and after three it is the person\'s to untie', () => {
  let mem = NO_MEMORY;
  let now = NOW;
  const due = [other(1, 'ABC-40')];
  const seen = [other(1, 'ABC-40', { myActivityAt: ago(0) })];
  for (let n = 1; n <= ROUNDS; n++) {
    const m = nextMoves(reviewing(due, mem, now))[0]!;
    assert.equal(m.do, 'review', `round ${n}`);
    mem = noteTry(noteTry(mem, m, now), m, now, { ok: true });
    now += 60_000;
    assert.deepEqual(nextMoves(reviewing(due, mem, now)), [], 'not begun twice');
    mem = settle(reviewing(seen, mem, now));
    assert.deepEqual(mem.tries, {});
  }
  const i = reviewing(due, mem, now);
  assert.deepEqual(reviewLanes(i).map((l) => [l.state, l.caption]), [['need', '3 rounds and still no agreement']]);
  assert.deepEqual(nextMoves(i), []);
  assert.equal(nextMoves(reviewing(due, retry(mem, reviewLanes(i)[0]!.key), now)).length, 1, 'the person gives it three more');
  assert.equal(settle(reviewing([], mem, now)).rounds, undefined, 'a closed pull request is forgotten');
});

test('the person\'s own pull request does not go round for ever either', () => {
  const asked = [pr(1, 'ABC-20', { review: 'changes_requested' })];
  let mem = NO_MEMORY;
  let now = NOW;
  for (let n = 1; n <= ROUNDS; n++) {
    const m = nextMoves(input({ prs: asked, memory: mem, now }))[0]!;
    assert.equal(m.do, 'address', `round ${n}`);
    mem = noteTry(noteTry(mem, m, now), m, now, { ok: true });
    now += 20 * 60_000;
    mem = settle(input({ prs: [pr(1, 'ABC-20')], memory: mem, now }));
  }
  const i = input({ prs: asked, memory: mem, now });
  assert.deepEqual(nextMoves(i), []);
  assert.deepEqual(lanes(i).map((l) => [l.state, l.caption]), [['need', '3 rounds and still no agreement']]);
});

test('a review that did not finish is tried three times, then it is the person\'s', () => {
  const prs = [other(1, 'ABC-40')];
  let mem = NO_MEMORY;
  let now = NOW;
  for (let n = 1; n <= TRIES; n++) {
    const m = nextMoves(reviewing(prs, mem, now))[0]!;
    mem = noteTry(noteTry(mem, m, now), m, now, { ok: false, why: 'no access' });
    now += 11 * 60_000;
  }
  const i = reviewing(prs, mem, now);
  assert.deepEqual(nextMoves(i), []);
  assert.deepEqual(reviewLanes(i).map((l) => [l.state, l.caption]), [['need', '3 tries failed']]);
});
