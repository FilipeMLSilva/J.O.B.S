//

import { NOT_FOR_THE_PR, prCheckRuns, suitesNotForThePr } from './prChecks.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciOf } from '../viewers/prModel.js';
import { mapPrNode } from './client.js';
import { latestChecks } from './latestChecks.js';

// The field case: two runs a newer push cancelled, then the run that matters, still going.
const FIELD = [
  { name: 'Mocked E2E', conclusion: null, at: '2026-11-02T11:09:16Z' },
  { name: 'check / Check', conclusion: 'success', at: '2026-11-02T11:08:55Z' },
  { name: 'Mocked E2E', conclusion: 'cancelled', at: '2026-11-02T11:05:32Z' },
  { name: 'check / Check', conclusion: 'success', at: '2026-11-02T11:05:16Z' },
  { name: 'Mocked E2E', conclusion: 'cancelled', at: '2026-11-02T11:04:43Z' },
];

test('superseded, cancelled runs no longer read as a failure while the newest run of the check is still going', () => {
  assert.equal(ciOf(FIELD.map(({ name, conclusion }) => ({ name, conclusion }))).state, 'pending', 'without times: the run still going is the newest');
  const latest = latestChecks(FIELD);
  assert.deepEqual(latest, [{ name: 'Mocked E2E', conclusion: null }, { name: 'check / Check', conclusion: 'success' }]);
  assert.equal(ciOf(latest).state, 'pending');
  assert.equal(ciOf(latestChecks([...FIELD, { name: 'Mocked E2E', conclusion: 'failure', at: '2026-11-02T11:09:16Z' }].slice(1))).state, 'failing', 'the newest run failing is a failure');
});

test('a run not started yet is the newest; a check with one run, or with no time, is kept as it is', () => {
  assert.deepEqual(latestChecks([{ name: 'e2e', conclusion: 'failure', at: '2026-11-02T10:00:00Z' }, { name: 'e2e', conclusion: null, at: '' }]), [{ name: 'e2e', conclusion: null }]);
  assert.deepEqual(latestChecks([{ name: 'lint', conclusion: 'failure' }, { name: 'ci/legacy', conclusion: 'success' }]), [{ name: 'lint', conclusion: 'failure' }, { name: 'ci/legacy', conclusion: 'success' }]);
});

test('the GraphQL listing applies it too (startedAt per check run)', () => {
  const node = { number: 196, title: 't', commits: { nodes: [{ commit: { committedDate: 'd', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
    { __typename: 'CheckRun', name: 'Mocked E2E', status: 'COMPLETED', conclusion: 'CANCELLED', startedAt: '2026-11-02T11:05:32Z' },
    { __typename: 'CheckRun', name: 'Mocked E2E', status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-11-02T11:09:16Z' },
  ] } } } }] } };
  const pr = mapPrNode(node as never, 'alice-dev');
  assert.deepEqual(pr.checks, [{ name: 'Mocked E2E', conclusion: null }]);
});

test('Second field case: checks cached before the rule (no start times; newest first) roll up to the newest run, not to the cancelled ones', () => {
  const stale = [
    { name: 'Build IPA', conclusion: 'success' },
    { name: 'Headless E2E', conclusion: 'success' },
    { name: 'Headless E2E', conclusion: 'cancelled' },
    { name: 'Build IPA', conclusion: 'cancelled' },
    { name: 'Headless E2E', conclusion: 'cancelled' },
    { name: 'Build IPA', conclusion: 'cancelled' },
    { name: 'check / Check', conclusion: 'success' },
  ];
  assert.deepEqual(ciOf(stale), { state: 'passing', failing: [] });
  assert.deepEqual(ciOf([{ name: 'e2e', conclusion: 'cancelled' }, { name: 'e2e', conclusion: 'failure' }]), { state: 'failing', failing: ['e2e'] }, 'a real failure is still a failure');
  assert.deepEqual(ciOf([{ name: 'e2e', conclusion: 'cancelled' }]), { state: 'failing', failing: ['e2e'] }, 'a cancelled run on its own still counts');
  assert.deepEqual(ciOf([{ name: 'e2e', conclusion: 'failure', at: '2026-11-02T12:00:00Z' }, { name: 'e2e', conclusion: 'success', at: '2026-11-02T11:00:00Z' }] as never), { state: 'failing', failing: ['e2e'] }, 'with times, the newest decides');
});

test('The check runs of a workflow started by hand, on a timer or by a dispatch are not the pull request\'s; the rest stay', () => {
  const outside = suitesNotForThePr({ workflow_runs: [{ event: 'workflow_dispatch', check_suite_id: 3 }, { event: 'schedule', check_suite_id: 4 }, { event: 'pull_request', check_suite_id: 1 }, { event: 'push', check_suite_id: 2 }] });
  assert.deepEqual([...outside].sort(), [3, 4]);
  const runs = { check_runs: [{ name: 'Build IPA', check_suite: { id: 1 } }, { name: 'Detox', check_suite: { id: 3 } }, { name: 'Wiz', check_suite: { id: 9 } }, { name: 'nightly', check_suite: { id: 4 } }] };
  assert.deepEqual(prCheckRuns(runs, outside).map((r) => r.name), ['Build IPA', 'Wiz'], 'a check app with no workflow run (Wiz) stays');
  assert.equal(NOT_FOR_THE_PR.has('pull_request'), false);
});
