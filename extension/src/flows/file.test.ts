import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFlow, consentMark, durationMs, fits, MAX_STEPS, parseFlow, refOf, writeFlow } from './file.js';
import { stepDef, STEPS } from './steps.js';
import { KINDS, type FlowFile } from './types.js';

const review = (): Record<string, unknown> & { steps: Record<string, Record<string, unknown>>; links: string[] } => ({
  jobsFlow: 1, id: 'review-when-opened', name: 'Review when opened', about: 'Drafts a review and posts it when I say yes.',
  steps: {
    opened: { use: 'on.pr-opened' },
    draft: { use: 'do.review-draft', with: { pr: '=opened.pr' }, atMost: { credits: 40 } },
    yes: { use: 'ask.show-text', with: { text: '=draft.review' }, after: '1 day' },
    post: { use: 'write.post-review', with: { pr: '=opened.pr', text: '=yes.text' } },
  },
  links: ['opened -> draft', 'draft -> yes', 'yes.approved -> post'],
});
const problems = (change: (f: ReturnType<typeof review>) => void): string[] => {
  const f = review();
  change(f);
  return checkFlow(f, stepDef).problems;
};
const one = (change: (f: ReturnType<typeof review>) => void, says: RegExp): void => {
  const p = problems(change);
  assert.equal(p.length, 1, `one problem, named once: ${JSON.stringify(p)}`);
  assert.match(p[0]!, says);
};

test('a good flow is read whole, and the same flow always gives the same text', () => {
  const r = checkFlow(review(), stepDef);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.links[2], { from: 'yes', way: 'approved', to: 'post' });
  assert.deepEqual(r.flow!.limits, { again: 'skip', runsPerHour: 10 }, 'the limits that are always on');
  const text = writeFlow(r.flow!);
  assert.equal(writeFlow(parseFlow(text, stepDef).flow!), text);
  assert.deepEqual(parseFlow(`\uFEFF${text}`, stepDef).problems, [], 'a file saved by Notepad reads the same');
});

test('the types protect: a text is never a target, a draft is never an approval', () => {
  one((f) => (f.steps.draft!.with = { pr: '=opened.title' }), /"Draft a review" \(draft\): "Pull request" needs a pull request, and .* gives text there/);
  one((f) => (f.steps.post!.with = { pr: '=opened.pr', text: '=draft.review' }), /"Review" needs a text you approved, and .* gives a draft there/);
  one((f) => (f.steps.post!.with = { pr: '=opened.pr', text: 'Looks good' }), /a text you approved, which only an earlier step can give/);
  for (const from of KINDS) for (const to of ['pr', 'ticket', 'approved'] as const) assert.equal(fits(from, to), from === to, `${from} into ${to}`);
  for (const s of STEPS) if (s.effect === 'write') assert.ok(s.alone !== 'yes', `${s.id}: a write never goes by itself without being named`);
});

test('what is wrong is said in words, one sentence each, with the step it is about', () => {
  one((f) => (f.links = [...f.links, 'post -> draft']), /round in a circle/);
  one((f) => (f.steps.extra = { use: 'tell.notify', with: { text: 'hi' } }), /Nothing leads to "Notify me" \(extra\)/);
  one((f) => (f.steps.opened = { use: 'on.time', with: { at: '25:00' } }, f.steps.draft!.with = { pr: 'acme/app#12' }, f.steps.post!.with = { pr: 'acme/app#12', text: '=yes.text' }), /"Time" needs a time such as 08:30/);
  one((f) => (f.steps.draft!.with = {}), /"Pull request" is empty/);
  one((f) => (f.steps.draft!.with = { pr: '=post.pr' }), /comes from "Post the review" \(post\), which gives nothing/);
  one((f) => (f.steps.draft!.with = { pr: '=opened' }), /points to nothing/);
  one((f) => (f.links[2] = 'yes.maybe -> post'), /can end as approved, notNow, noAnswer, not "maybe"/);
  one((f) => (f.links = [...f.links, f.links[0]!]), /is there twice/);
  one((f) => (f.steps.yes!.after = 'soon'), /"after" is written as/);
  one((f) => (f.steps.opened!.after = '1 day'), /only a step that asks/);
  one((f) => (f.steps.yes!.atMost = { credits: 5 }), /uses no credits/);
  one((f) => (f.links = [...f.links, 'toString -> post']), /there is no step "toString"/);
  one((f) => (f.steps.draft!.with = { pr: '=opened.pr', constructor: 'x' }), /has no field "constructor"/);
  assert.match(checkFlow({ jobsFlow: 1, id: 'a', name: 'A', steps: { go: { use: 'on.by-hand' }, x: { use: 'tell.notify', with: { text: '=go.constructor' } } }, links: ['go -> x'] }, stepDef).problems[0]!, /gives nothing, not "constructor"/);
  one((f) => (f.on = true), /"on" is not part of a flow/);
  one((f) => (f.limits = { runsPerHour: 1000 }), /from 1 to 60/);
  assert.match(problems((f) => (f.steps.two = { use: 'on.by-hand' }))[0]!, /A flow has one start; this one has 2/);
  assert.match(problems((f) => (f.steps.draft!.use = 'do.merge')).join(' '), /J\.O\.B\.S has no step "do\.merge"/);
});

test('a value is only what its field takes', () => {
  const at = (use: string, w: Record<string, unknown>): string[] => checkFlow({ jobsFlow: 1, id: 'a', name: 'A', steps: { go: { use: 'on.by-hand' }, x: { use, with: w } }, links: ['go -> x'] }, stepDef).problems;
  assert.deepEqual(at('do.review-draft', { pr: 'acme/widget-app#12', ticket: 'ABC-7' }), []);
  for (const pr of ['12', 'acme/app', 'acme/app#x', '../a#1;rm', 7]) assert.equal(at('do.review-draft', { pr }).length, 1, String(pr));
  assert.deepEqual(at('get.standup', { period: 'today' }), []);
  assert.match(at('get.standup', { period: 'never' })[0]!, /one of today, yesterday, since-yesterday/);
  assert.match(at('get.docs', { query: 'x'.repeat(2001) })[0]!, /longer than 2000/);
  assert.deepEqual(at('get.docs', { query: '==a' }), [], 'a text that begins with = is written ==');
  assert.match(at('get.docs', { query: 'a', merge: 'yes' })[0]!, /has no field "merge"/);
});

test('whatever the file holds, reading it never throws and never says it is fine', () => {
  for (const raw of [null, 1, 'x', [], {}, { jobsFlow: 1 }, { jobsFlow: 1, steps: [], links: {} }, { jobsFlow: 1, id: 'a', name: 'b', steps: { a: null, B: {}, c: { use: 7 } }, links: [1, 'a', 'a -> zz'] }, { jobsFlow: '1' }, { jobsFlow: 1, id: 'a', name: 'b', steps: { constructor: { use: 'constructor' } } }]) {
    const r = checkFlow(raw, stepDef);
    assert.ok(r.problems.length > 0 && r.flow === undefined, JSON.stringify(raw));
  }
  assert.match(parseFlow('{', stepDef).problems[0]!, /not valid JSON/);
  assert.match(parseFlow('x'.repeat(70_000), stepDef).problems[0]!, /too large/);
  const many = { jobsFlow: 1, id: 'a', name: 'b', steps: Object.fromEntries(Array.from({ length: MAX_STEPS + 1 }, (_, i) => [`s${i}`, { use: 'on.by-hand' }])), links: [] };
  assert.match(checkFlow(many, stepDef).problems[0]!, /at most 25 steps; this one has 26/);
  const newer = checkFlow({ ...review(), jobsFlow: 2 }, stepDef);
  assert.deepEqual([newer.newer, newer.flow], [true, undefined], 'a newer file is shown, not run');
});

test('the consent holds while the flow does the same, and falls with anything that changes what it does', () => {
  const mark = (change: (f: FlowFile) => void = () => undefined): string => {
    const f = structuredClone(checkFlow(review(), stepDef).flow!);
    change(f);
    return consentMark(f);
  };
  const was = mark();
  assert.equal(mark((f) => ((f.name = 'Another name'), (f.about = 'x'), f.links.reverse(), (f.steps = Object.fromEntries(Object.entries(f.steps).reverse())))), was, 'a name, a note, the order of the lines');
  assert.notEqual(mark((f) => (f.steps.draft!.atMost = { credits: 400 })), was, 'a higher limit');
  assert.notEqual(mark((f) => (f.steps.draft!.with = { pr: 'acme/app#1' })), was, 'another target');
  assert.notEqual(mark((f) => void f.links.pop()), was, 'another order');
  assert.notEqual(mark((f) => (f.limits.runsPerHour = 60)), was, 'more runs');
});

test('small words: times and references', () => {
  assert.deepEqual([durationMs('30 minutes'), durationMs('1 day'), durationMs('0 days'), durationMs('31 days'), durationMs('1 week')], [1_800_000, 86_400_000, undefined, undefined, undefined]);
  assert.deepEqual([refOf('=a.b'), refOf('a.b'), refOf(3)], [{ step: 'a', field: 'b' }, undefined, undefined]);
  assert.equal(new Set(STEPS.map((s) => s.id)).size, STEPS.length);
});
