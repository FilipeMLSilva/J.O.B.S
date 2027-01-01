import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIONS } from '../automations/actions.js';
import { EVENTS, OUTPUT_KINDS, seedRecipe, type Recipe } from '../automations/model.js';
import { parseFlow, writeFlow } from './file.js';
import { recipeToFlow } from './migrate.js';
import { stateOf, valuesFor } from './state.js';
import { stepDef } from './steps.js';

const recipe = (o: Partial<Recipe> & { act?: string; params?: Record<string, string> } = {}): Recipe => {
  const { act, params, ...rest } = o;
  return { ...seedRecipe(), ...rest, action: { behaviour: act ?? 'fetch-jira-tickets', params: params ?? {} } };
};
const flowOf = (r: Recipe) => {
  const m = recipeToFlow(r);
  assert.ok('flow' in m, JSON.stringify(m));
  return m.flow;
};

test('the seeded recipe becomes a flow with the same time, days, work and place', () => {
  const f = flowOf(seedRecipe());
  assert.deepEqual(f.steps.start, { use: 'on.time', with: { at: '10:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'], zone: 'local' } });
  assert.equal(f.steps.work!.use, 'get.my-work');
  assert.deepEqual(f.steps.tell, { use: 'tell.inbox', with: { text: '=work.text' } });
  assert.equal(f.id, 'fetch-my-jira-tickets');
});

test('every start, action and output: a whole flow or a reason, never something in between', () => {
  const params: Record<string, Record<string, string>> = { 'docs-search': { query: 'retry' }, 'archive-search': { query: 'retry' }, 'review-draft': { repo: 'acme/widget', pr: '7' }, 'story-check': { story: 'ABC-1' } };
  const left: string[] = [];
  for (const a of ACTIONS)
    for (const trigger of [seedRecipe().trigger, ...EVENTS.map((event) => ({ type: 'event' as const, event }))])
      for (const type of OUTPUT_KINDS) {
        const m = recipeToFlow(recipe({ act: a.id, params: params[a.id] ?? {}, trigger, output: { type } }));
        if ('left' in m) left.push(a.id);
        else assert.deepEqual(parseFlow(writeFlow(m.flow), stepDef).problems, []);
      }
  // these write, or look at a file by its path: they stay recipes until their own step exists
  assert.deepEqual([...new Set(left)], ['secret-scan', 'run-ticket', 'log-work', 'post-review', 'jira-write']);
});

test('the pull request and the ticket of the event reach the work', () => {
  const f = flowOf(recipe({ act: 'review-draft', trigger: { type: 'event', event: 'prOpened' } }));
  const links = parseFlow(writeFlow(f), stepDef).links;
  const s = stateOf(f, links, [{ t: 'start', at: 1, run: 'r', flow: f.id, mark: '', why: 'event', given: { pr: 'acme/widget#7', title: 'x' } }], stepDef);
  assert.equal(s.steps.work, 'ready');
  assert.deepEqual(valuesFor(f, 'work', s.given), { pr: 'acme/widget#7' });
  assert.equal(flowOf(recipe({ act: 'story-check', trigger: { type: 'event', event: 'ticketAssigned' } })).steps.work!.with!.ticket, '=start.ticket');
  assert.equal(flowOf(recipe({ act: 'review-draft', params: { repo: 'acme/other', pr: '3' }, trigger: { type: 'event', event: 'prOpened' } })).steps.work!.with!.pr, 'acme/other#3', 'its own one wins');
});

test('what does not say what it is about stays a recipe, with the reason', () => {
  for (const [r, says] of [
    [recipe({ act: 'review-draft' }), /which pull request/],
    [recipe({ act: 'story-check' }), /which ticket/],
    [recipe({ act: 'docs-search' }), /no words/],
    [recipe({ act: 'story-check', params: { story: 'the login one' } }), /needs a ticket/],
  ] as const) {
    const m = recipeToFlow(r);
    assert.ok('left' in m);
    assert.match(m.left, says);
  }
});
