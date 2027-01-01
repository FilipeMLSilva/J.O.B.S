// Today's automations as flows. A recipe (trigger, action, output) is a flow of three steps, so nobody has to draw again what already works. What has no
// step yet is left where it is, with the reason: it keeps running as a recipe, and nothing is lost or half turned. Pure.

import { actionById } from '../automations/actions.js';
import type { Recipe } from '../automations/model.js';
import { checkFlow, DEFAULT_LIMITS, FLOW_VERSION } from './file.js';
import { stepDef } from './steps.js';
import type { FlowFile, FlowStep, Value } from './types.js';

export type Migrated = { flow: FlowFile } | { left: string };

/** A fixed text that begins with "=" is written "==", or it would be read as a reference. */
const fixed = (v: string): string => (v.startsWith('=') ? `=${v}` : v);

function startOf(r: Recipe): FlowStep {
  const t = r.trigger;
  if (t.type === 'time') return { use: 'on.time', with: { at: t.at, days: [...t.days], zone: t.timezone } };
  return { use: { editorOpened: 'on.editor-opened', prOpened: 'on.pr-opened', ticketAssigned: 'on.ticket-assigned' }[t.event] };
}

/** The step that does the recipe's work, and the field its result is in; or why there is none. */
function workOf(r: Recipe): { step: FlowStep; gives: string } | { left: string } {
  const p = r.action.params;
  const event = r.trigger.type === 'event' ? r.trigger.event : undefined;
  const given = (o: Record<string, Value | undefined>): Record<string, Value> => Object.fromEntries(Object.entries(o).filter((e): e is [string, Value] => e[1] !== undefined && e[1] !== ''));
  switch (r.action.behaviour) {
    case 'fetch-jira-tickets':
      return { step: { use: 'get.my-work' }, gives: 'text' };
    case 'standup-summary':
      return { step: { use: 'get.standup', with: given({ period: p['period'] }) }, gives: 'text' };
    case 'docs-search':
    case 'archive-search':
      return p['query'] ? { step: { use: r.action.behaviour === 'docs-search' ? 'get.docs' : 'get.archive', with: { query: fixed(p['query']) } }, gives: 'text' } : { left: 'It has no words to search for.' };
    case 'review-draft': {
      // the recipe's own pull request wins over the one of the event, as it does today
      const pr = p['repo'] && p['pr'] ? `${p['repo']}#${p['pr']}` : event === 'prOpened' ? '=start.pr' : undefined;
      return pr ? { step: { use: 'do.review-draft', with: given({ pr, ticket: p['ticket'] }) }, gives: 'review' } : { left: 'It does not say which pull request.' };
    }
    case 'story-check': {
      const ticket = p['story'] || (event === 'ticketAssigned' ? '=start.ticket' : undefined);
      return ticket ? { step: { use: 'do.check-ticket', with: { ticket } }, gives: 'text' } : { left: 'It does not say which ticket.' };
    }
    default:
      return { left: `Flows have no step for "${actionById(r.action.behaviour)?.label ?? r.action.behaviour}" yet.` };
  }
}

export function recipeToFlow(r: Recipe): Migrated {
  const work = workOf(r);
  if ('left' in work) return work;
  const tell = { inbox: 'tell.inbox', notification: 'tell.notify', report: 'tell.report' }[r.output.type];
  const c = checkFlow(
    {
      jobsFlow: FLOW_VERSION, id: r.id, name: r.name,
      steps: { start: startOf(r), work: work.step, tell: { use: tell, with: { text: `=work.${work.gives}` } } },
      links: ['start -> work', 'work -> tell'],
      limits: { ...DEFAULT_LIMITS },
    },
    stepDef,
  );
  // what the checks refuse (a ticket key that is not one) stays a recipe, and the reason is the check's own
  return c.flow ? { flow: c.flow } : { left: c.problems[0] ?? 'It could not be read as a flow.' };
}
