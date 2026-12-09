// E5 M1: every pipeline template parses, carries the safety floor, and the committed files are what the
// shared builder renders. Anything that writes is gated by `approve` and never scheduled.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { ACTIONS } from './actions.js';
import { seedRecipe, WEEKDAYS } from './model.js';
import { HEADLESS_BEHAVIOURS, cliBehaviourFor, compileWorkflow } from './workflow.js';
import { renderTemplates } from './workflowTemplates.js';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Job {
  if?: string;
  'timeout-minutes'?: number;
  steps: Step[];
}
interface Wf {
  on: Record<string, { inputs?: Record<string, unknown> } | null>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, Job>;
}

const dir = path.resolve(__dirname, '..', '..', '..', 'headless', 'workflows');
const templates = renderTemplates();
const writers = new Set(ACTIONS.filter((a) => a.writes).map((a) => cliBehaviourFor(a.id)));

/** The safety floor one workflow must meet. `allowWrite` names the write permissions the file may hold ungated. */
function checkSafety(label: string, wf: Wf, allowWrite: string[] = []): void {
  assert.ok(wf.permissions && Object.keys(wf.permissions).length > 0, `${label}: permissions is present and non-empty`);
  assert.equal(wf.permissions.contents, 'read', `${label}: contents is read`);
  const jobs = Object.values(wf.jobs);
  assert.ok(jobs.length === 1, `${label}: one job`);
  const job = jobs[0];
  assert.equal(typeof job['timeout-minutes'], 'number', `${label}: timeout-minutes is set`);
  assert.ok((job['timeout-minutes'] as number) <= 30, `${label}: timeout is short`);
  assert.ok(wf.concurrency?.group, `${label}: concurrency group is set`);
  const last = job.steps.at(-1)!;
  assert.match(last.uses ?? '', /^actions\/upload-artifact@/, `${label}: the last step uploads the incident reports`);
  assert.equal(last.if, '${{ always() }}', `${label}: ...even when the run failed`);
  assert.match(last.with?.path ?? '', /incident-reports/, `${label}: ...from the incident-reports folder`);
  for (const s of job.steps) {
    if (s.run !== undefined) assert.ok(!s.run.includes('${{'), `${label}: step "${s.name}" interpolates an expression into a shell script (inject through env instead)`);
  }
  const gated = wf.on.workflow_dispatch?.inputs?.approve !== undefined && job.if === '${{ inputs.approve == true }}';
  for (const [perm, level] of Object.entries(wf.permissions)) {
    if (level !== 'write' || gated) continue;
    assert.ok(perm !== 'pull-requests' && perm !== 'contents', `${label}: ${perm}: write is never allowed without an approve gate`);
    assert.ok(allowWrite.includes(perm), `${label}: ${perm}: write is not allowed without an approve gate`);
  }
  if (gated) assert.deepEqual(Object.keys(wf.on), ['workflow_dispatch'], `${label}: a gated write runs by hand only`);
}

test('five templates, each a valid YAML document with the expected triggers', () => {
  assert.deepEqual(templates.map((t) => t.file).sort(), ['docs-drift.yml', 'inbox-digest.yml', 'pr-review-draft.yml', 'secret-scan.yml', 'story-check.yml']);
  const on = Object.fromEntries(templates.map((t) => [t.file, Object.keys((parse(t.yaml) as Wf).on)]));
  assert.deepEqual(on['pr-review-draft.yml'], ['pull_request']);
  assert.deepEqual(on['secret-scan.yml'], ['pull_request', 'push']);
  assert.deepEqual(on['story-check.yml'], ['workflow_dispatch']);
  assert.deepEqual(on['docs-drift.yml'], ['schedule', 'workflow_dispatch']);
  assert.deepEqual(on['inbox-digest.yml'], ['schedule', 'workflow_dispatch']);
  const wf = (f: string) => parse(templates.find((t) => t.file === f)!.yaml) as Wf & { on: { schedule: { cron: string }[] } };
  assert.match(wf('inbox-digest.yml').on.schedule[0].cron, /^\d+ \d+ \* \* 1-5$/, 'weekdays');
  assert.match(wf('docs-drift.yml').on.schedule[0].cron, /^\d+ \d+ \* \* \d$/, 'weekly');
  assert.ok(wf('story-check.yml').on.workflow_dispatch!.inputs!.ticket, 'a ticket key input');
});

test('every template meets the safety floor: minimal permissions, timeout, concurrency, incident upload', () => {
  for (const t of templates) checkSafety(t.file, parse(t.yaml) as Wf, t.file === 'pr-review-draft.yml' ? ['checks'] : []);
});

test('no template holds pull-requests: write or contents: write, and none runs a writing behaviour', () => {
  for (const t of templates) {
    const wf = parse(t.yaml) as Wf;
    assert.notEqual(wf.permissions!['pull-requests'], 'write', t.file);
    assert.notEqual(wf.permissions!.contents, 'write', t.file);
    for (const b of t.behaviours) assert.ok(!writers.has(b), `${t.file} runs ${b}, which writes`);
    for (const s of Object.values(wf.jobs)[0].steps) {
      for (const m of s.run?.matchAll(/jobs-headless run ([a-z-]+)/g) ?? []) assert.ok(!writers.has(m[1]), `${t.file}: ${m[1]} writes`);
    }
  }
});

test('the PR review draft shows a check-run summary only: no review, no comment', () => {
  const t = templates.find((x) => x.file === 'pr-review-draft.yml')!;
  const wf = parse(t.yaml) as Wf;
  assert.deepEqual(wf.permissions, { contents: 'read', 'pull-requests': 'read', checks: 'write' });
  const scripts = Object.values(wf.jobs)[0].steps.map((s) => s.run ?? '').join('\n');
  assert.match(scripts, /repos\/\$REPO\/check-runs/);
  assert.doesNotMatch(scripts, /gh pr (review|comment|merge)|\/reviews|\/comments|issues\/|--method (PUT|PATCH|DELETE)/);
});

test('a writing recipe compiles to a workflow that meets the same floor, gated by approve', () => {
  for (const a of ACTIONS.filter((x) => x.writes && HEADLESS_BEHAVIOURS.includes(cliBehaviourFor(x.id)))) {
    const r = { ...seedRecipe(), paused: false, trigger: { type: 'time' as const, at: '10:00', days: [...WEEKDAYS], timezone: 'UTC' }, action: { behaviour: a.id, params: {} } };
    const wf = parse(compileWorkflow(r, Date.parse('2026-10-02T08:00:00Z')).yaml) as Wf;
    checkSafety(`recipe:${a.id}`, wf);
    assert.equal(Object.values(wf.jobs)[0].if, '${{ inputs.approve == true }}');
  }
});

test('the checker rejects an ungated write permission', () => {
  const bad = parse(
    'on: { pull_request: null }\npermissions: { contents: read, pull-requests: write }\nconcurrency: { group: g }\njobs: { j: { timeout-minutes: 5, steps: [ { uses: "actions/upload-artifact@v4", if: "${{ always() }}", with: { path: "x/incident-reports/" } } ] } }',
  ) as Wf;
  assert.throws(() => checkSafety('bad', bad), /pull-requests: write/);
});

test('the committed headless/workflows/*.yml are exactly what the shared builder renders', () => {
  for (const t of templates) {
    const file = path.join(dir, t.file);
    assert.ok(fs.existsSync(file), `${t.file} is committed (run: node headless/scripts/gen-workflows.mjs)`);
    assert.equal(fs.readFileSync(file, 'utf8'), t.yaml, `${t.file} is stale (run: node headless/scripts/gen-workflows.mjs)`);
  }
});
