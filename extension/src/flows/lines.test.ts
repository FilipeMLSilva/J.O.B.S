// The four basic flows, what may be changed in them, copies, and what the work reads from a flow.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { addLine, addStep, copyOf, inside, removeStep, stepsFor, whyNot } from './edit.js';
import { conditionOf, decide, meets, walk, wayName, waysOf, type Facts } from './facts.js';
import { checkFlow, consentMark, parseFlow, writeFlow } from './file.js';
import { BASIC_IDS, BASICS, folded, leftOut, PARTS, recipeOf, segmentsOf, slotPicks } from './lines.js';
import { FlowShelf } from './shelf.js';
import { STEPS, stepDef } from './steps.js';
import type { FlowFile } from './types.js';

const DEV = BASICS.development;
const linksOf = (f: FlowFile) => checkFlow(f, stepDef).links;
const problems = (f: FlowFile): string => checkFlow(f, stepDef).problems.join('\n');
const steps = (start: FlowFile['steps'][string], ...uses: (string | FlowFile['steps'][string])[]): FlowFile => {
  const all = [start, ...uses.map((u) => (typeof u === 'string' ? { use: u } : u))];
  const way = (u: string): string => ({ 'ask.go-on': '.yes', 'if.ticket': '.yes' })[u] ?? '';
  return { jobsFlow: 1, id: 'mine', name: 'Mine', steps: Object.fromEntries(all.map((s, i) => [`s${i}`, s])), links: all.slice(1).map((_, i) => `s${i}${way(all[i]!.use)} -> s${i + 1}`), limits: { again: 'skip', runsPerHour: 10 } };
};
const READY = { use: 'on.tag', with: { tags: ['ready'] } };
const dev = (...names: string[]): string[] => names.map((n) => `dev.${n}`);

test('the four basic flows are whole, and each is one line of work', () => {
  for (const id of BASIC_IDS) {
    const c = checkFlow(BASICS[id], stepDef);
    assert.deepEqual(c.problems, [], id);
    const [s] = segmentsOf(BASICS[id], c.links);
    assert.equal(s!.ids.length, Object.keys(BASICS[id].steps).length - 1);
    const f = folded(BASICS[id], c.links);
    assert.deepEqual([Object.keys(f.flow.steps).length, f.links.length], [2, 1]);
  }
  assert.deepEqual(recipeOf(DEV, linksOf(DEV)), { flow: 'development', name: 'Development', picks: {}, toMerge: true, without: [], after: {} });
  for (const d of PARTS) assert.ok(!STEPS.some((s) => s.id === d.id), `${d.id} is listed once`);
});

test('a basic flow keeps its steps: none goes, none comes between, and its start stays', () => {
  assert.match(problems(removeStep(DEV, 'tests')), /keeps its own steps\. To have other ones, make a copy/);
  assert.match(problems(addStep(DEV, 'tell.notify', { after: 'plan', way: 'then', to: 'develop' }).flow), /./);
  const ask = STEPS.find((s) => s.id === 'ask.go-on')!;
  assert.ok(whyNot(DEV, ask, { after: 'planning', way: 'then', to: 'development' }), 'nothing between its own steps');
  assert.equal(whyNot(DEV, ask, { after: 'start', way: 'then', to: 'research' }), undefined, 'before the first');
  assert.equal(whyNot(DEV, STEPS.find((s) => s.id === 'tell.notify')!, { after: 'merge', way: 'then' }), undefined, 'after the last');
  const other: FlowFile = { ...DEV, steps: { ...DEV.steps, start: { use: 'on.tag', with: { tags: ['backlog'] } } } };
  assert.match(problems(other), /when "Development" starts stays as it is/);
  const more = addStep(addStep(DEV, 'write.label', { after: 'start', way: 'then', to: 'research' }).flow, 'tell.notify', { after: 'merge', way: 'then' });
  const f = more.flow;
  f.steps['label']!.with = { ...f.steps['label']!.with, label: 'in-flow' };
  f.steps['notify']!.with = { text: 'Merged' };
  f.steps['planning']!.with = { model: 'claude-opus-5.5' };
  const c = checkFlow(f, stepDef);
  assert.deepEqual(c.problems, []);
  assert.deepEqual(Object.values(folded(f, c.links).flow.steps).map((s) => s.use), ['on.tag', 'line.dev', 'write.label', 'tell.notify']);
  assert.deepEqual(slotPicks(recipeOf(f, c.links)), { planning: { model: 'claude-opus-5.5' } });
  assert.ok(!stepsFor(DEV).some((d) => d.id.startsWith('dev.')), 'the list offers no second Plan');
});

test('a copy is free: steps go, a question comes between, and each step still needs what it works on', () => {
  const copy = copyOf(DEV, 'Quick fix', []);
  assert.deepEqual([copy.id, problems(copy)], ['quick-fix', '']);
  const less = ['tests', 'selfReview', 'docs'].reduce((f, id) => removeStep(f, id), copy);
  assert.equal(problems(less), '');
  assert.deepEqual(recipeOf(less, linksOf(less))!.without, ['tests', 'self-review', 'docs']);
  assert.deepEqual(leftOut(less, linksOf(less)).map((w) => w.slice(0, 24)), ['No tests were written for', 'J.O.B.S did not review th', 'The documentation was not'].map((w) => w.slice(0, 24)), 'said with the words of the pull request');
  assert.match(problems(removeStep(copy, 'checks')), /needs "Checks" before it/);
  assert.match(problems(removeStep(copy, 'planning')), /needs "Plan" before it/);
  assert.match(problems(removeStep(copy, 'pr')), /leads to "Pull request", and it is not there/);
  const at = { after: 'checks', way: 'then', to: 'docs' };
  assert.ok(inside(copy, at));
  const asks = addStep(copy, 'ask.go-on', at);
  assert.equal(asks.flow.steps[asks.id]!.after, undefined, 'a question in the middle of the work has no time limit');
  assert.equal(problems(asks.flow), '');
  assert.deepEqual(recipeOf(asks.flow, linksOf(asks.flow))!.after, { checks: [{ id: 'goOn', use: 'ask.go-on', text: 'Go on?' }] });
  assert.ok(whyNot(copy, STEPS.find((s) => s.id === 'get.my-work')!, at), 'what the run cannot carry stays out of it');
  assert.ok(whyNot(copy, STEPS.find((s) => s.id === 'ask.go-on')!, { after: 'commitPush', way: 'then', to: 'pr' }));
});

test('the answer to a review weighs each comment before it changes anything: no flow goes without that', () => {
  const A = BASICS.address;
  assert.deepEqual(Object.values(A.steps).map((s) => s.use), ['on.tag', 'address.research', 'address.weigh', 'address.change', 'address.checks', 'address.push', 'address.reply']);
  const copy = copyOf(A, 'My answers', []);
  assert.equal(problems(copy), '');
  assert.match(problems(removeStep(copy, 'weigh')), /needs "Weigh" before it/);
  assert.match(problems(removeStep(copy, 'research')), /needs "Research" before it/);
  assert.match(problems(removeStep(copy, 'reply')), /leads to "Reply", and it is not there/);
  assert.match(problems(steps(READY, ...PARTS.filter((d) => d.line === 'address').map((d) => d.id))), /works on a pull request, and this flow does not start with one/);
});

test('spikes: research, plan, develop and a notice: the work ends there', () => {
  const f = steps(READY, { use: 'if.ticket', with: { if: ['title contains [SPIKE]'] } }, ...dev('research', 'planning', 'development'), { use: 'tell.notify', with: { text: 'Done' } });
  const c = checkFlow(f, stepDef);
  assert.deepEqual(c.problems, []);
  assert.deepEqual([recipeOf(f, c.links)!.until, recipeOf(f, c.links)!.without], ['development', []]);
  assert.deepEqual(leftOut(f, c.links), [], 'no pull request, so nothing is missing in one');
  const x = folded(f, c.links);
  assert.deepEqual(Object.values(x.flow.steps).map((s) => s.use), ['on.tag', 'if.ticket', 'line.dev', 'tell.notify']);
  assert.deepEqual(x.links.map((l) => `${l.from}.${l.way}>${l.to}`), ['s0.then>s1', 's1.yes>s2', 's2.then>s5']);
  const plan = steps(READY, ...dev('research', 'planning'));
  assert.equal(recipeOf(plan, linksOf(plan))!.until, 'planning');
});

test('work that could not be done as drawn is refused in words', () => {
  assert.match(problems(steps(READY, ...dev('research', 'development', 'planning'))), /comes too late: it goes before "Develop"/);
  assert.match(problems(steps({ use: 'on.tag', with: { tags: ['needs-review'] } }, 'review.read')), /leads to "Post the verdict"/);
  assert.match(problems(steps(READY, 'review.read', 'review.verdict')), /works on a pull request, and this flow does not start with one/);
  assert.match(problems(steps({ use: 'on.time', with: { at: '09:00' } }, ...dev('research'))), /works on a ticket, and this flow does not start with one/);
  assert.match(problems(steps({ use: 'on.tag', with: { tags: ['needs-input'] } }, 'get.my-work')), /yours alone: no flow starts with it/);
  const two = steps(READY, ...dev('research', 'planning', 'development'), { use: 'tell.notify', with: { text: 'a' } });
  two.links.push('s1 -> s4');
  assert.match(problems(two), /two lead on from it/);
  const into = steps(READY, ...dev('research', 'planning'));
  into.links.push('s0 -> s2');
  assert.match(problems(into), /entered at its first step only/);
  const middle = steps(READY, ...dev('research', 'planning'), { use: 'write.move', with: { ticket: '=s0.ticket', to: 'Done' } }, ...dev('development'));
  assert.match(problems(middle), /is not in the row of the others/);
});

test('a condition is one line a person reads, and what is not known is never met', () => {
  assert.deepEqual(conditionOf('assigned to is not me'), { field: 'assigned to', op: 'is not', value: 'me' });
  assert.deepEqual(conditionOf('title does not contain  [SPIKE]'), { field: 'title', op: 'does not contain', value: '[SPIKE]' });
  assert.equal(conditionOf('weather is good'), undefined);
  const f: Facts = { title: '[SPIKE] Which queue', priority: 'Low', who: 'nobody', labels: ['backend'], repo: 'acme/widget-api' };
  for (const yes of ['title contains [spike]', 'priority is low', 'priority is not High', 'assigned to is nobody', 'label is backend', 'label is not frontend', 'repository is widget-api']) assert.ok(meets(yes, f), yes);
  for (const no of ['type is Bug', 'type is not Bug', 'status is not Done', 'title contains', 'label is frontend']) assert.ok(!meets(no, f), no);
  const s = (match?: string) => ({ use: 'if.ticket', with: { if: ['priority is Low', 'assigned to is me'], ...(match ? { match } : {}) } });
  assert.deepEqual([decide(s(), f), decide(s('any'), f)], ['no', 'yes']);
  const split = { use: 'if.split', with: { by: 'priority', values: ['High', 'Low'] } };
  assert.deepEqual([waysOf(split, stepDef('if.split')!), decide(split, f), wayName(split, 'b'), decide(split, {})], [['a', 'b', 'other'], 'b', 'Low', 'other']);
  assert.match(problems(steps(READY, { use: 'if.ticket', with: { if: ['title contains'] } })), /has no value yet/);
  const wrong = steps(READY, split, 'get.my-work');
  wrong.links = ['s0 -> s1', 's1.c -> s2'];
  assert.match(problems(wrong), /can end as a, b, other, not "c"/);
});

test('a flow that only looks at a ticket does nothing for it', () => {
  const f = steps(READY, { use: 'if.ticket', with: { if: ['title contains [SPIKE]'] } }, 'dev.research');
  const c = checkFlow(f, stepDef);
  assert.equal(walk(f, c.links, { title: '[SPIKE] a' }, stepDef).does, true);
  assert.deepEqual(walk(f, c.links, { title: 'a' }, stepDef), { ids: ['s0', 's1'], does: false });
});

test('a whole line is added at once, where the person put it', () => {
  const f = steps(READY, { use: 'tell.notify', with: { text: 'a' } });
  const a = addLine(f, 'dev', { after: 's0', way: 'then', to: 's1' }, 'dev.development');
  assert.equal(problems(a.flow), '');
  assert.deepEqual(segmentsOf(a.flow, linksOf(a.flow))[0]!.parts, ['research', 'planning', 'development']);
});

test('the shelf: a basic flow is always there, its own version needs a yes, and it can be switched off', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flows-basic-'));
  const shelf = new FlowShelf(dir, () => 1000);
  assert.deepEqual((await shelf.basics()).map((b) => [b.id, b.on, b.own]), [['development', true, false], ['review', true, false], ['address', true, false], ['refinement', true, false]]);
  const own: FlowFile = structuredClone(DEV);
  own.steps['development']!.with = { model: 'claude-opus-5.5' };
  await shelf.save(own);
  assert.deepEqual([(await shelf.basic('development')).own, (await shelf.recipe('ABC-1')).picks], [false, {}], 'nobody agreed to it yet');
  await shelf.turnOn(own);
  assert.deepEqual((await shelf.recipe('ABC-1')).picks, { development: { model: 'claude-opus-5.5' } });
  await shelf.setBasic('development', false);
  assert.deepEqual([(await shelf.basic('development')).on, (await shelf.basic('development')).own], [false, true]);
  await shelf.setBasic('development', true);
  assert.equal((await shelf.basic('development')).on, true);
  await fs.writeFile(shelf.file('development'), '{ not a flow');
  assert.deepEqual((await shelf.recipe('ABC-1')).picks, {}, 'the one that ships works');
  assert.deepEqual(await shelf.all(), [], 'a basic flow is not one of the person\'s');
});

test('the shelf: the flow that took a ticket says how its run goes, also after a reload; the order is the person\'s', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flows-order-'));
  const shelf = new FlowShelf(dir, () => 1000);
  const spikes = { ...steps(READY, ...dev('research', 'planning')), id: 'spikes', name: 'Spikes' };
  const b = { ...steps(READY, ...dev('research')), id: 'b', name: 'B' };
  for (const f of [spikes, b]) await shelf.save(f);
  await shelf.worksOn('abc-1', 'spikes');
  assert.deepEqual([(await new FlowShelf(dir).recipe('ABC-1')).until, (await shelf.recipe('ABC-2')).until], ['planning', undefined]);
  await shelf.worksOn('ABC-1', undefined);
  assert.equal((await shelf.recipe('ABC-1')).flow, 'development');
  assert.deepEqual((await shelf.all()).map((f) => f.id), ['b', 'spikes']);
  await shelf.arrange(['spikes', 'b']);
  assert.deepEqual((await shelf.all()).map((f) => f.id), ['spikes', 'b']);
  await shelf.turnOn(spikes);
  assert.deepEqual((await shelf.all()).map((f) => [f.id, f.on]), [['spikes', true], ['b', false]], 'a yes keeps its place');
});

test('the file says the same after it was written, and a new model is a new yes', () => {
  const f = copyOf(DEV, 'A', []);
  const again = parseFlow(writeFlow(f), stepDef).flow!;
  assert.equal(consentMark(again), consentMark(f));
  again.steps['planning']!.with = { model: 'x' };
  assert.notEqual(consentMark(again), consentMark(f));
});
