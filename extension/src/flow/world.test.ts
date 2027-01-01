// Where the work stands in its flow, what the queue knows in the words of the flows, and what a tag makes Flow do. The queue is the real one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEV_ANSWERS, BASICS, type BasicId } from '../flows/lines.js';
import { checkFlow } from '../flows/file.js';
import { READY_MADE } from '../flows/page.js';
import { placesOf, type Drawn } from '../flows/places.js';
import type { KeptRun } from '../flows/runs.js';
import { stepDef } from '../flows/steps.js';
import type { FlowFile } from '../flows/types.js';
import { selfMatcher } from '../queue/identity.js';
import { buildQueue, type PrInput, type TicketInput } from '../queue/states.js';
import { tagDef } from '../flows/facts.js';
import { lanes, moveId, nextMoves, noteTry, NO_MEMORY, PLACES, PR_LANE, settle, type FlowInput, type Move } from './core.js';
import { rowsOf, seenIn, StepClock, thingsOf } from './world.js';

const NOW = Date.parse('2027-01-04T10:00:00Z');
const ago = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();
const ticket = (key: string, o: Partial<TicketInput> = {}): TicketInput => ({ key, summary: `Title of ${key}`, status: 'To Do', assignee: 'ana', reporter: 'bob', created: ago(200), priority: 'Medium', priorityPos: 2, priorityCount: 5, sprint: true, ...o });
const pr = (number: number, key: string, o: Partial<PrInput> = {}): PrInput =>
  ({ repo: 'acme/widget-app', number, title: `[${key}] Title of ${key}`, author: 'ana-gh', headRef: `${key}-x`, draft: false, createdAt: ago(5), ci: 'passing', review: 'pending', merge: 'blocked', ...o });
function input(o: { tickets?: TicketInput[]; prs?: PrInput[]; flows?: FlowInput['flows'] } & Partial<Pick<FlowInput, 'memory' | 'now' | 'refines' | 'reviews'>> = {}): FlowInput {
  const q = buildQueue({ now: NOW, me: { github: 'ana-gh', jira: 'ana' }, prs: o.prs ?? [], tickets: o.tickets ?? [], runs: [], decisions: [] });
  const key = (t: string): string | undefined => /\b(ABC-\d+)\b/.exec(t)?.[1];
  return {
    items: q.items, tickets: o.tickets ?? [], me: selfMatcher({ jira: 'ana' }), mine: (it) => it.kind !== 'pr' || it.person === 'ana-gh', keyOf: (it) => it.ref.key ?? key(it.title),
    memory: o.memory ?? NO_MEMORY, settings: { atOnce: 3, withPeople: 8, free: false }, now: o.now ?? NOW,
    ...(o.flows ? { flows: o.flows } : {}), ...(o.refines ? { refines: o.refines } : {}), ...(o.reviews ? { reviews: o.reviews } : {}),
  };
}
const drawn = (f: FlowFile): Drawn => ({ flow: f, links: checkFlow(f, stepDef).links });
const made = (id: string): FlowFile => READY_MADE.find((f) => f.id === id)!;
const find = (id: string): Drawn | undefined => ((f) => f && drawn(f))(BASICS[id as BasicId] ?? READY_MADE.find((f) => f.id === id));
const own = (f: FlowFile) => ({ id: f.id, ...drawn(f) });

test('the places of Development are the places of a line, in its order; a flow around it shows them in the middle of its own', () => {
  const dev = placesOf(drawn(BASICS.development), find);
  assert.equal(dev.length, PLACES.length, 'committing and the pull request are one place, as on the line');
  assert.deepEqual(dev.slice(0, 3).map((p) => p.name), ['Picked up', 'Research', 'Plan']);
  const around = placesOf(drawn(made('spikes')), find);
  assert.deepEqual(around.slice(0, dev.length).map((p) => p.key), dev.map((p) => p.key), 'the same places, so that one line can show the work');
  assert.equal(around.at(-1)!.name, 'Notify me');
  const self: FlowFile = { ...made('spikes'), id: 'me', steps: { start: { use: 'on.tag', with: { tags: ['ready'] } }, again: { use: 'do.flow', with: { flow: 'me' } } }, links: ['start -> again'] };
  assert.equal(placesOf({ flow: self, links: [{ from: 'start', way: 'then', to: 'again' }] }, (id) => (id === 'me' ? { flow: self, links: [] } : undefined)).length, 2, 'a flow that names itself ends');
});

test('each ticket and pull request with its tags and what a condition may ask', () => {
  const things = thingsOf(input({
    tickets: [ticket('ABC-1', { priority: 'Low', labels: ['spike'], issuetype: 'Story' }), ticket('ABC-2', { assignee: 'carol' })],
    prs: [pr(7, 'ABC-3', { ci: 'failing' })],
  }));
  const one = things.find((t) => t.key === 'ABC-1')!;
  assert.deepEqual([one.tags[0], one.about, one.facts.priority, one.facts.who, one.facts.labels], ['ready', 'ticket', 'Low', 'me', ['spike']]);
  assert.ok(!things.find((t) => t.key === 'ABC-2')?.tags.includes('ready'), 'somebody else\'s ticket is not ready for this person');
  const p = things.find((t) => t.key === 'acme/widget-app#7')!;
  assert.deepEqual([p.about, p.title, p.tags], ['pr', 'Title of ABC-3', ['ci-failed']]);
  const names = seenIn({ tickets: [ticket('A-1', { labels: ['b', 'a'] }), ticket('A-2', { labels: ['b'], status: 'Done' }), ticket('A-3')], items: [] });
  assert.deepEqual([names.labels, names.statuses[0]], [['b', 'a'], 'To Do'], 'the most used first');
});

test('since when it stands there is said only when this window saw it arrive', () => {
  const c = new StepClock();
  assert.equal(c.see('ABC-1', 'dev.tests', 1000), undefined, 'it was there before anyone looked');
  assert.equal(c.see('ABC-1', 'dev.checks', 5000), 5000);
  assert.equal(c.see('ABC-1', 'dev.checks', 9000), 5000);
});

test('a ticket inside a flow of the person\'s is a row of that flow; a run that is no ticket\'s line has one of its own, and an ended one has none', () => {
  const i = input({ tickets: [ticket('ABC-1')], prs: [pr(7, 'ABC-1')] });
  const f = made('spikes');
  const run = (id: string, subject: string | undefined, more: KeptRun['lines'] = []): KeptRun => ({ run: id, flow: f, lines: [{ t: 'start', at: NOW, run: id, flow: f.id, mark: '', why: 'event', given: { ticket: subject ?? '', title: 'The title' }, ...(subject ? { subject } : {}) }, ...more] });
  const ports = { sub: () => ['Story'], since: () => undefined, credits: () => 12 };
  const rows = rowsOf({ lanes: lanes(i), reviews: [] }, [run('r1', 'ABC-1'), run('r2', 'ABC-9'), run('r3', 'ABC-8', [{ t: 'over', at: NOW, how: 'done' }])], ports);
  assert.deepEqual(rows.map((r) => [r.key, r.flow, r.run]), [['ABC-1', 'spikes', 'r1'], ['ABC-9', 'spikes', 'r2']]);
  assert.equal(rows[0]!.credits, 12);
  assert.equal(rows[1]!.title, 'The title');
});

test('what Development answers by itself, as the tag panel says it, is what a line of a pull request does', () => {
  const does = Object.entries(PR_LANE).filter(([id, l]) => l!.state === 'run' && tagDef(id)?.alone === 'you').map(([id]) => id);
  assert.deepEqual([...DEV_ANSWERS].sort(), [...does, 'blocked'].sort(), '"blocked" is worked out apart: a conflict, or a branch behind its base');
});

test('a tag starts the first flow of the person that has something to do for it, once; another one answers when the tag has gone and come back', () => {
  const tell: FlowFile = { jobsFlow: 1, id: 'red', name: 'Red', steps: { start: { use: 'on.tag', with: { tags: ['ci-failed'] } }, say: { use: 'tell.notify', with: { text: 'A check failed' } } }, links: ['start -> say'], limits: { again: 'skip', runsPerHour: 10 } };
  const flows = { own: [own(made('spikes')), own(tell)], off: [], more: [] } as unknown as FlowInput['flows'];
  const at = (memory = NO_MEMORY, ci: PrInput['ci'] = 'failing', now = NOW): FlowInput => input({ prs: [pr(7, 'ABC-3', { ci })], flows, memory, now });
  const moves = nextMoves(at());
  assert.deepEqual(moves.map((m) => [m.do, m.key]), [['flow', 'acme/widget-app#7']], 'and Development does not repair it as well');
  const m = moves[0] as Extract<Move, { do: 'flow' }>;
  assert.equal(m.flow, 'red');
  const began = noteTry(noteTry(NO_MEMORY, m, NOW), m, NOW, { ok: true });
  assert.deepEqual(Object.values(began.took ?? {}).map((t) => t.flow), ['red']);
  assert.ok(!began.tries[moveId(m)], 'a start that went is no try');
  assert.deepEqual(nextMoves(at(began)), [], 'the tag is still there: it is not taken twice');
  const hour = NOW + 3_600_000;
  const gone = settle(at(began, 'passing', hour));
  assert.deepEqual(gone.took ?? {}, {}, 'the tag went away');
  assert.equal(nextMoves(at({ ...NO_MEMORY, ...gone }, 'failing', hour))[0]?.do, 'flow');
});

test('needs refinement goes to the basic refinement, and to a flow with steps of the person\'s when it has some', () => {
  const t = [ticket('ABC-5', { status: 'Refinement', labels: ['refine-by-devs'], sprint: false })];
  const i = input({ tickets: t, refines: () => true });
  if (!thingsOf(i).some((x) => x.tags.includes('needs-refinement'))) assert.fail('the queue no longer calls this ticket "needs refinement": give the test one that it does');
  assert.deepEqual(nextMoves(i).map((m) => m.do), ['refine']);
  const more = input({ tickets: t, refines: () => true, flows: { own: [], off: [], more: ['refinement'] } as unknown as FlowInput['flows'] });
  assert.deepEqual(nextMoves(more).map((m) => [m.do, 'flow' in m ? m.flow : '']), [['flow', 'refinement']]);
  const off = input({ tickets: t, refines: () => true, flows: { own: [], off: ['refinement'], more: [] } as unknown as FlowInput['flows'] });
  assert.deepEqual(nextMoves(off), [], 'switched off: it waits for the person');
});
