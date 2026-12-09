// The guarded `gh` runner admits exactly one new shape for the GitHub client: the credential fallback `gh auth token --hostname <host>`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusalFor } from '../live/allowList.js';

test('gh auth token --hostname <host> is allowed and nothing else under gh auth', () => {
  assert.equal(refusalFor('gh', ['auth', 'token', '--hostname', 'ghe.example.test']), undefined);
  assert.equal(refusalFor('gh', ['auth', 'token', '--hostname', 'github.com']), undefined);
  // M6: the gh wrapper reads which hosts gh is signed in to (`gh auth status`, alone or for one host); never with --show-token.
  assert.equal(refusalFor('gh', ['auth', 'status']), undefined);
  assert.equal(refusalFor('gh', ['auth', 'status', '--hostname', 'ghe.example.test']), undefined);
  for (const bad of [['auth', 'token'], ['auth', 'token', '--hostname'], ['auth', 'token', '--hostname', '-x'], ['auth', 'token', '--hostname', 'a b'], ['auth', 'token', '--hostname', 'h', '--secure-storage'], ['auth', 'token', '-h', 'h'], ['auth', 'login'], ['auth', 'status', '--show-token'], ['auth', 'status', '--hostname', '-x'], ['auth', 'logout'], ['auth', 'refresh', '--hostname', 'h'], ['auth', 'setup-git']]) {
    assert.match(refusalFor('gh', bad) ?? '', /is not on the live-path allow-list/, bad.join(' '));
  }
});

test('the GitHub client adds no gh route beyond that: the old read shapes and the merge refusal are unchanged', () => {
  assert.equal(refusalFor('gh', ['api', '--include', '--hostname', 'h.test', 'repos/a/b/pulls?state=open&per_page=100']), undefined);
  assert.match(refusalFor('gh', ['api', 'graphql', '--hostname', 'h.test', '-f', 'query=query{viewer{login}}']) ?? '', /allowed only as the assignable-actors probe/);
  assert.match(refusalFor('gh', ['pr', 'merge', '1']) ?? '', /merg/);
});

test('The head commit\'s workflow runs are a read-only GET route (to leave runs started by hand out of a PR\'s checks)', () => {
  assert.equal(refusalFor('gh', ['api', '--include', '--hostname', 'h.test', 'repos/a/b/actions/runs?head_sha=0123456789abcdef0123456789abcdef01234567&per_page=100']), undefined);
  assert.match(refusalFor('gh', ['api', '-X', 'POST', '--hostname', 'h.test', 'repos/a/b/actions/runs/1/rerun']) ?? '', /allow-list/);
});
