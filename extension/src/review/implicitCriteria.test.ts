//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { implicitTicket, isDependencyBump } from './implicitCriteria.js';

test('a dependency bump gets bump criteria; any other PR the general ones; both in the shape the draft reads', () => {
  assert.equal(isDependencyBump({ title: 'Bump ip-address from 10.4.0 to 10.7.4' }), true);
  assert.equal(isDependencyBump({ title: 'chore(deps): bump lodash from 4.17.20 to 4.17.21' }), true);
  assert.equal(isDependencyBump({ title: 'Update dependencies', author: 'renovate[bot]' }), true);
  assert.equal(isDependencyBump({ title: 'Fix the login' }), false);
  const bump = implicitTicket({ title: 'Bump ip-address from 10.4.0 to 10.7.4', body: 'Release notes...', author: 'dependabot[bot]' });
  assert.match(bump.description, /^This pull request names no Jira ticket/);
  assert.match(bump.description, /Its description:\nRelease notes\.\.\./);
  assert.match(bump.description, /Acceptance criteria:\n- Only the dependency the title names changes[\s\S]*\n- The checks that run on the pull request pass/);
  const plain = implicitTicket({ title: 'Fix the login' });
  assert.match(plain.description, /Acceptance criteria:\n- The change does what the pull request's title and description say: Fix the login\./);
  assert.doesNotMatch(plain.description, /Its description/);
});
