// Required checks that never reported made a pull request read as passing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciOf } from '../viewers/prModel.js';
import { mapPrNode } from './client.js';
import { requiredFromRest, withRequiredChecks } from './requiredChecks.js';

const REQUIRED = ['Wiz IaC Scanner', 'Wiz Secret Scanner', 'check / Check', 'Build IPA', 'check / CodeQL (ruby)'];

test('4 reported checks all passed but 3 required ones never started: the PR is pending, never passing; each missing one is listed as waiting', () => {
  const reported = [{ name: 'Wiz IaC Scanner', conclusion: 'success' }, { name: 'Wiz Secret Scanner', conclusion: 'success' }, { name: 'Wiz SAST Scanner', conclusion: 'success' }];
  assert.equal(ciOf(reported).state, 'passing', 'what GitHub listed alone');
  const all = withRequiredChecks(reported, REQUIRED);
  assert.equal(ciOf(all).state, 'pending');
  assert.deepEqual(all.filter((c) => 'expected' in c && c.expected).map((c) => c.name), ['check / Check', 'Build IPA', 'check / CodeQL (ruby)']);
  assert.equal(ciOf(withRequiredChecks([{ name: 'wiz iac scanner', conclusion: 'failure' }], REQUIRED)).state, 'failing', 'a failure still wins');
  assert.deepEqual(withRequiredChecks(reported, undefined), reported, 'nothing required: unchanged');
});

test('the required list is read from rulesets and branch protection alike (REST), and from the GraphQL listing', () => {
  const rules = [{ type: 'pull_request' }, { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Build IPA' }, { context: 'check / Check' }] } }];
  assert.deepEqual(requiredFromRest(rules, { contexts: ['Wiz IaC Scanner', 'Build IPA'], checks: [{ context: 'check / CodeQL (ruby)' }] }), ['Build IPA', 'check / Check', 'Wiz IaC Scanner', 'check / CodeQL (ruby)']);
  assert.deepEqual(requiredFromRest({ message: 'Not Found' }, { message: 'Not Found' }), [], 'no rights or no rules: nothing, never a stop');
  const pr = mapPrNode({ number: 1, title: 't', baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ['Build IPA'] } }, commits: { nodes: [{ commit: { committedDate: 'd', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } }, 'me');
  assert.equal(ciOf(pr.checks).state, 'pending');
});
