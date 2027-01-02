import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addStep, ALL_STEPS, connect, flowId, mayDo, order, removeStep, setLimits, setStep, setValue, sourcesFor, whyNot } from './edit.js';
import { checkFlow, parseFlow, writeFlow } from './file.js';
import { stepDef } from './steps.js';
import type { FlowFile } from './types.js';

const EMPTY: FlowFile = { jobsFlow: 1, id: 'mine', name: 'Mine', steps: {}, links: [], limits: { again: 'skip', runsPerHour: 10 } };
const check = (f: FlowFile) => checkFlow(f, stepDef);
/** Built with the page's own acts: a start, then one step after another. */
function build(...uses: string[]): FlowFile {
  let f = EMPTY;
  let last: string | undefined;
  for (const use of uses) {
    const r = addStep(f, use, last ? { after: last, way: stepDef(f.steps[last]!.use)!.ways[0]! } : undefined);
    f = r.flow;
    last = r.id;
  }
  return f;
}

test('a flow built step by step is whole with nothing typed: each step finds what it needs', () => {
  const f = build('on.pr-opened', 'do.review-draft', 'ask.show-text', 'write.post-review', 'tell.inbox');
  assert.deepEqual(check(f).problems, []);
  assert.equal(f.steps.reviewDraft!.with!.pr, '=prOpened.pr');
  assert.equal(f.steps.postReview!.with!.text, '=showText.text');
  assert.equal(f.steps.postReview!.with!.pr, '=prOpened.pr');
  assert.equal(f.steps.reviewDraft!.with!.ticket, undefined, 'an optional field nothing gives stays empty');
  assert.deepEqual(check(build('on.time', 'get.my-work', 'tell.notify')).problems, []);
});

test('a step put between two takes its place, and taking it out joins them again', () => {
  const f = build('on.time', 'get.my-work', 'tell.inbox');
  const r = addStep(f, 'ask.go-on', { after: 'myWork', way: 'done', to: 'inbox' });
  assert.deepEqual(order(r.flow), ['time', 'myWork', 'goOn', 'inbox']);
  assert.deepEqual(check(r.flow).problems, []);
  assert.deepEqual(removeStep(r.flow, r.id), f, 'the very same flow as before');
});

test('what a removed step gave is taken from another one, or is said to be empty', () => {
  const two = build('on.time', 'get.standup', 'get.my-work', 'tell.inbox');
  assert.equal(two.steps.inbox!.with!.text, '=myWork.text', 'the nearest');
  const one = removeStep(two, 'myWork');
  assert.equal(one.steps.inbox!.with!.text, '=standup.text');
  const none = removeStep(one, 'standup');
  assert.deepEqual(check(none).problems, ['"Put in my feed" (inbox): "Text" is empty; it needs text.']);
  assert.ok(check(none).draft, 'it is still shown, to be worked on');
});

test('the picker says why a step does not fit, and never offers one that cannot be made whole', () => {
  const at = { after: 'time', way: 'then' };
  const f = build('on.time');
  assert.match(whyNot(f, stepDef('on.by-hand')!, at)!, /has a start already/);
  assert.match(whyNot(f, stepDef('write.post-review')!, at)!, /a text you approved/);
  assert.match(whyNot(f, stepDef('ask.show-text')!, at)!, /a draft/);
  assert.match(whyNot(EMPTY, stepDef('get.my-work')!)!, /Choose a start first/);
  assert.equal(whyNot(f, stepDef('get.my-work')!, at), undefined);
});

test('values, limits and the time of a question', () => {
  let f = build('on.time', 'get.my-work', 'ask.go-on', 'tell.notify');
  f = setValue(f, 'time', 'at', '07:45');
  f = setValue(f, 'goOn', 'question', '');
  assert.match(check(f).problems[0]!, /"Question" is empty/);
  f = setValue(f, 'goOn', 'question', 'Send it?');
  f = setStep(f, 'goOn', { after: '2 hours' });
  f = setLimits(f, { creditsPerDay: 30, again: 'replace' });
  assert.deepEqual(check(f).problems, []);
  assert.deepEqual([f.steps.time!.with!.at, f.steps.goOn!.after, f.limits], ['07:45', '2 hours', { again: 'replace', runsPerHour: 10, creditsPerDay: 30 }]);
  assert.equal(setLimits(f, { creditsPerDay: 0 }).limits.creditsPerDay, undefined, 'empty is no limit');
  const src = sourcesFor(f, 'notify', stepDef('tell.notify')!.in.text!);
  assert.deepEqual(src.map((s) => `${s.step}.${s.field}`), ['myWork.text', 'time.day']);
});

test('another way out gets its own steps', () => {
  const f = build('on.time', 'get.my-work', 'tell.inbox');
  const r = addStep(f, 'tell.notify', { after: 'myWork', way: 'failed' });
  assert.ok(r.flow.links.includes('myWork.failed -> notify'));
  const off = connect(r.flow, { from: 'myWork', way: 'failed', to: 'notify' }, false);
  assert.match(check(off).problems[0]!, /Nothing leads to "Notify me"/);
  assert.deepEqual(connect(off, { from: 'myWork', way: 'failed', to: 'notify' }, true), r.flow);
});

test('the consent names every step that writes, spends or asks', () => {
  const f = build('on.pr-opened', 'do.review-draft', 'ask.show-text', 'write.post-review');
  assert.deepEqual(mayDo(f).map((m) => m.kind), ['start', 'spend', 'ask', 'write']);
  assert.deepEqual(mayDo(build('on.time', 'get.my-work', 'tell.inbox')).map((m) => m.kind), ['start', 'read', 'local']);
});

test('names become ids', () => {
  assert.equal(flowId('Revisão quando é pedida!', []), 'revisao-quando-e-pedida');
  assert.equal(flowId('Mine', ['mine', 'mine-2']), 'mine-3');
  assert.equal(flowId('???', []), 'flow');
  assert.match(flowId('x'.repeat(200), ['x'.repeat(56)]), /^x{56}-2$/);
});

test('whatever is pressed, in any order, the flow is always one the page can show and the file can hold', () => {
  let seed = 7;
  const pick = <T,>(l: readonly T[]): T => l[(seed = (seed * 1103515245 + 12345) % 2147483648) % l.length]!;
  for (let round = 0; round < 60; round++) {
    let f = EMPTY;
    for (let n = 0; n < 25; n++) {
      const ids = Object.keys(f.steps);
      const from = ids.length ? pick(ids) : undefined;
      const act = pick(['add', 'add', 'between', 'remove', 'cut'] as const);
      const links = check(f).links;
      if (act === 'remove' && from) f = removeStep(f, from);
      else if (act === 'cut' && links.length) f = connect(f, pick(links), false);
      else {
        const l = act === 'between' && links.length ? pick(links) : undefined;
        const at = l ? { after: l.from, way: l.way, to: l.to } : from ? { after: from, way: pick(stepDef(f.steps[from]!.use)!.ways) } : undefined;
        const def = pick(ALL_STEPS.filter((d) => !whyNot(f, d, at)).concat(ids.length ? [] : ALL_STEPS.filter((d) => d.effect === 'start')));
        if (def) f = addStep(f, def.id, at).flow;
      }
      const c = check(f);
      const shown = c.flow ?? c.draft;
      assert.ok(shown, `round ${round}: ${JSON.stringify(c.problems)}`);
      assert.deepEqual(shown, f, 'nothing is lost between the page and the file');
      assert.deepEqual(parseFlow(writeFlow(f), stepDef).problems, c.problems);
      assert.equal(new Set(order(f)).size, Object.keys(f.steps).length);
    }
  }
});
