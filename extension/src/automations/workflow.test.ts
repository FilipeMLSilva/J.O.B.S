import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { ACTIONS } from './actions.js';
import { ALL_DAYS, WEEKDAYS, seedRecipe, type Recipe, type TimeTrigger } from './model.js';
import { slotsBetween, zonedParts } from './schedule.js';
import { HEADLESS_BEHAVIOURS, WorkflowCompileError, cliBehaviourFor, compileWorkflow, cronFor } from './workflow.js';

const NOW = Date.parse('2026-10-02T08:00:00Z');
const base = (over: Partial<Recipe> = {}): Recipe => ({ ...seedRecipe(), paused: false, ...over });
const timeRecipe = (at: string, timezone: string, days = [...WEEKDAYS], behaviour = 'fetch-jira-tickets'): Recipe =>
  base({ trigger: { type: 'time', at, days, timezone }, action: { behaviour, params: {} } });

interface Workflow {
  name: string;
  on: { schedule?: { cron: string }[]; workflow_dispatch?: unknown; pull_request?: { types: string[] } };
  jobs: Record<string, { 'runs-on': string; if?: string; steps: { name?: string; id?: string; if?: string; run?: string; uses?: string }[] }>;
}
const runStep = (steps: { run?: string }[]) => steps.find((s) => s.run?.startsWith('jobs-headless run'))!;
const load = (r: Recipe): Workflow => parse(compileWorkflow(r, NOW).yaml) as Workflow;

test('the seeded example compiles to YAML that parses, with schedule cron and workflow_dispatch', () => {
  const seed = { ...seedRecipe(), trigger: { ...seedRecipe().trigger, timezone: 'Europe/Lisbon' } as TimeTrigger };
  const out = compileWorkflow(seed, NOW);
  const wf = parse(out.yaml) as Workflow;
  assert.ok(wf.on.workflow_dispatch !== undefined, 'workflow_dispatch is present');
  assert.ok(Array.isArray(wf.on.schedule) && wf.on.schedule.length === 2, 'Lisbon has two offsets, so two cron lines');
  assert.deepEqual(
    wf.on.schedule!.map((c) => c.cron).sort(),
    ['0 10 * * 1,2,3,4,5', '0 9 * * 1,2,3,4,5'].sort(),
  );
  const steps = wf.jobs['fetch-my-jira-tickets'].steps;
  assert.equal(runStep(steps).run, 'jobs-headless run inbox');
  assert.match(out.yaml, /ALWAYS UTC/, 'the UTC note is in a comment');
  assert.match(out.yaml, /Europe\/Lisbon/);
  assert.ok(out.fileName.endsWith('.yml'));
});

test('a fixed-offset zone gets one cron line and no daylight-saving guard', () => {
  const wf = load(timeRecipe('10:00', 'Asia/Tokyo'));
  assert.deepEqual(wf.on.schedule, [{ cron: '0 1 * * 1,2,3,4,5' }]);
  assert.equal(wf.jobs['fetch-my-jira-tickets'].steps.some((s) => s.id === 'gate'), false);
});

test('UTC is unchanged, and the mapping is written as a comment', () => {
  const out = compileWorkflow(timeRecipe('10:00', 'UTC', [...ALL_DAYS]), NOW);
  assert.deepEqual((parse(out.yaml) as Workflow).on.schedule, [{ cron: '0 10 * * 0,1,2,3,4,5,6' }]);
  assert.match(out.yaml, /UTC\+00:00\s+->\s+10:00 UTC/);
});

test('a conversion that crosses midnight moves the days of the week', () => {
  // 01:00 Mon-Fri in Tokyo (UTC+9) is 16:00 UTC the previous day: Sun-Thu.
  assert.equal(cronFor({ type: 'time', at: '01:00', days: [...WEEKDAYS], timezone: 'Asia/Tokyo' }, 9 * 3_600_000).cron, '0 16 * * 0,1,2,3,4');
  // 23:30 Mon-Fri in New York in winter (UTC-5) is 04:30 UTC the next day: Tue-Sat.
  assert.equal(cronFor({ type: 'time', at: '23:30', days: [...WEEKDAYS], timezone: 'America/New_York' }, -5 * 3_600_000).cron, '30 4 * * 2,3,4,5,6');
});

/** Fires of a `m h * * dows` cron in UTC during [from, to], by brute force over minutes. */
function cronFires(cron: string, from: number, to: number): number[] {
  const [m, h, , , dows] = cron.split(' ');
  const set = new Set(dows.split(',').map(Number));
  const out: number[] = [];
  const start = Math.ceil(from / 60_000) * 60_000;
  for (let t = start; t <= to; t += 60_000) {
    const d = new Date(t);
    if (d.getUTCMinutes() === Number(m) && d.getUTCHours() === Number(h) && set.has(d.getUTCDay())) out.push(t);
  }
  return out;
}

test('cron/timezone mapping: across a whole year the (cron + daylight guard) fires exactly at the recipe slots', () => {
  const from = Date.parse('2026-01-01T00:00:00Z');
  const to = Date.parse('2026-12-31T23:59:00Z');
  for (const [at, tz, days] of [
    ['10:00', 'Europe/Lisbon', WEEKDAYS],
    ['08:30', 'America/New_York', ALL_DAYS],
    ['23:30', 'America/Los_Angeles', WEEKDAYS],
    ['00:15', 'Europe/Berlin', ['mon', 'sat']],
    ['10:00', 'Asia/Kolkata', ALL_DAYS],
    ['02:30', 'Australia/Sydney', WEEKDAYS],
  ] as [string, string, TimeTrigger['days']][]) {
    const trig: TimeTrigger = { type: 'time', at, days, timezone: tz };
    const wf = load(base({ trigger: trig }));
    const crons = wf.on.schedule!.map((c) => c.cron);
    const hasGate = wf.jobs['fetch-my-jira-tickets'].steps.some((s) => s.id === 'gate');
    const expected = slotsBetween(trig, from - 1, to);
    // Keep fires where the guard (local hour equals the recipe hour, local day is a recipe day) lets them through.
    const fires = crons
      .flatMap((c) => cronFires(c, from, to))
      .filter((t) => {
        if (!hasGate) return true;
        const p = zonedParts(t, tz);
        const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
        const name = (['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const)[dow];
        return p.hour === Number(at.slice(0, 2)) && days.includes(name);
      })
      .sort((a, b) => a - b);
    assert.deepEqual(fires, expected, `${at} ${tz}`);
  }
});

test('a DST zone carries the guard step and its comment; non-schedule runs always pass it', () => {
  const out = compileWorkflow(timeRecipe('10:00', 'America/New_York'), NOW);
  const wf = parse(out.yaml) as Workflow;
  const steps = wf.jobs['fetch-my-jira-tickets'].steps;
  const gate = steps.find((s) => s.id === 'gate')!;
  assert.match(gate.run!, /TZ=America\/New_York/);
  assert.match(gate.run!, /GITHUB_EVENT_NAME" != "schedule"/);
  assert.equal(steps.find((s) => s.id === 'gate') !== undefined && steps.filter((s) => s.if === "${{ steps.gate.outputs.go == 'true' }}").length, 1);
  assert.ok(out.notes.some((n) => n.includes('daylight saving')));
});

test('params become --flag value; values are quoted for the shell', () => {
  const wf = load(base({ action: { behaviour: 'docs-search', params: { query: 'onboarding' } }, trigger: { type: 'time', at: '09:00', days: ['mon'], timezone: 'UTC' } }));
  assert.equal(runStep(wf.jobs['fetch-my-jira-tickets'].steps).run, "jobs-headless run docs-search --query 'onboarding'");
});

test('a recipe with an unsafe param is refused, not escaped', () => {
  const bad = base({ action: { behaviour: 'docs-search', params: { query: 'a; rm -rf /' } } });
  assert.throws(() => compileWorkflow(bad, NOW), WorkflowCompileError);
});

test('a PR-opened recipe compiles to pull_request opened and passes the PR number', () => {
  const wf = load(base({ trigger: { type: 'event', event: 'prOpened' }, action: { behaviour: 'review-draft', params: { ticket: 'ACME-1' } } }));
  assert.deepEqual(wf.on.pull_request, { types: ['opened'] });
  const run = runStep(wf.jobs['fetch-my-jira-tickets'].steps).run!;
  assert.match(run, /^jobs-headless run review-draft --ticket 'ACME-1' --pr "\$\{\{ github\.event\.pull_request\.number \}\}"/);
});

test('editor-opened and ticket-assigned recipes cannot be workflows and say why', () => {
  assert.throws(() => compileWorkflow(base({ trigger: { type: 'event', event: 'editorOpened' } }), NOW), /only exists inside VS Code/);
  assert.throws(() => compileWorkflow(base({ trigger: { type: 'event', event: 'ticketAssigned' } }), NOW), /Jira event/);
});

const exportable = (a: { id: string }): boolean => HEADLESS_BEHAVIOURS.includes(cliBehaviourFor(a.id));

test('an action with no headless CLI behaviour is refused with the reason, not exported as a workflow the CLI would refuse', () => {
  const refused = ['standup-summary', 'log-work', 'post-review', 'jira-write'];
  assert.deepEqual(ACTIONS.filter((a) => !exportable(a)).map((a) => a.id).sort(), [...refused].sort());
  for (const id of refused) {
    assert.throws(
      () => compileWorkflow(timeRecipe('10:00', 'UTC', [...WEEKDAYS], id), NOW),
      (err: unknown) => err instanceof WorkflowCompileError && err.message.includes(`no "${id}" behaviour`) && err.message.includes('still runs inside VS Code'),
      id,
    );
  }
});

test('a writing behaviour has no schedule, and its step needs the approve input', () => {
  for (const a of ACTIONS.filter((x) => x.writes && exportable(x))) {
    const out = compileWorkflow(timeRecipe('10:00', 'UTC', [...WEEKDAYS], a.id), NOW);
    const wf = parse(out.yaml) as Workflow;
    assert.equal(wf.on.schedule, undefined, `${a.id} must not be scheduled`);
    assert.ok(wf.on.workflow_dispatch);
    assert.equal(wf.jobs['fetch-my-jira-tickets'].if, '${{ inputs.approve == true }}');
    assert.equal(runStep(wf.jobs['fetch-my-jira-tickets'].steps).run, `jobs-headless run ${cliBehaviourFor(a.id)}`);
  }
});

test('every exportable behaviour compiles to the E4 CLI contract: jobs-headless run <behaviour>', () => {
  for (const a of ACTIONS.filter(exportable)) {
    const out = compileWorkflow(timeRecipe('10:00', 'UTC', [...WEEKDAYS], a.id), NOW);
    const run = runStep((parse(out.yaml) as Workflow).jobs['fetch-my-jira-tickets'].steps).run!;
    assert.match(run, new RegExp(`^jobs-headless run ${cliBehaviourFor(a.id)}( |$)`));
  }
});

test('a recipe name with newlines or quotes cannot break out of the YAML', () => {
  const r = base({ name: 'x"\nevil: true' });
  const wf = parse(compileWorkflow(r, NOW).yaml) as Workflow & { evil?: unknown };
  assert.equal(wf.evil, undefined);
  assert.ok(wf.name.startsWith('J.O.B.S - x'));
});
