//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GhApiPort } from '../inbox/ghApi.js';
import { BranchScanner, keysInBranch } from './ticketBranches.js';

const KEYS = new Set(['ABC-7', 'ABC-70']);

test('keysInBranch: whole keys only, any case, only those on the board', () => {
  assert.deepEqual(keysInBranch('feature/ABC-7-add-a-thing', KEYS), ['ABC-7']);
  assert.deepEqual(keysInBranch('bugfix/abc-70-fix', KEYS), ['ABC-70']);
  assert.deepEqual(keysInBranch('feature/ABC-701-other', KEYS), [], 'ABC-701 is not ABC-70 or ABC-7');
  assert.deepEqual(keysInBranch('feature/XABC-7-x', KEYS), [], 'XABC-7 is another key');
  assert.deepEqual(keysInBranch('main', KEYS), []);
});

function api(calls: string[]): GhApiPort {
  const answers: Record<string, unknown> = {
    'repos/acme/api': { default_branch: 'main' },
    'repos/acme/api/branches?per_page=100&page=1': [
      { name: 'main', commit: { sha: 'm1' } },
      { name: 'feature/ABC-7-x', commit: { sha: 's1' } },
      { name: 'feature/ABC-70-empty', commit: { sha: 's2' } },
      { name: 'feature/ABC-999-not-on-board', commit: { sha: 's3' } },
    ],
    'repos/acme/api/compare/main...feature%2FABC-7-x': { ahead_by: 3, behind_by: 5, commits: [{ author: { login: 'old' }, commit: { author: { name: 'Old', date: '2026-10-20T10:00:00Z' } } }, { author: { login: 'carol' }, commit: { author: { name: 'Carol', date: '2026-10-22T10:00:00Z' } } }] },
    'repos/acme/api/compare/main...feature%2FABC-70-empty': { ahead_by: 0, commits: [] },
    'repos/acme/web': { default_branch: 'develop' },
    'repos/acme/web/branches?per_page=100&page=1': [{ name: 'feature/ABC-7-web', commit: { sha: 'w1' } }],
    'repos/acme/web/compare/develop...feature%2FABC-7-web': { ahead_by: 1, commits: [{ author: null, commit: { author: { name: 'Dave D', date: '2026-10-23T08:00:00Z' } } }] },
  };
  return {
    get: async (path) => {
      calls.push(path);
      if (!(path in answers)) throw new Error(`HTTP 404 ${path}`);
      return { status: 200, headers: {}, body: answers[path] };
    },
  };
}

test('the scan: each key with its branches that have commits beyond the default branch, across repositories; the last author and time', async () => {
  const calls: string[] = [];
  const port = api(calls);
  const targets = [
    { host: 'ghe.example.test', slug: 'acme/api', repoArg: 'ghe.example.test/acme/api' },
    { host: 'ghe.example.test', slug: 'acme/web', repoArg: 'ghe.example.test/acme/web' },
    { host: 'ghe.example.test', slug: 'acme/gone', repoArg: 'ghe.example.test/acme/gone' },
  ];
  const traces: string[] = [];
  const s = new BranchScanner({ targets: () => targets, api: () => port, trace: (l) => traces.push(l) });
  const found = await s.scan(KEYS);
  assert.deepEqual([...found.keys()], ['ABC-7']);
  // each branch also carries its commits (newest first), files and page.
  assert.deepEqual(
    found.get('ABC-7')!.map(({ repo, branch, sha, ahead, author, at }) => ({ repo, branch, sha, ahead, author, at })),
    [
      { repo: 'ghe.example.test/acme/api', branch: 'feature/ABC-7-x', sha: 's1', ahead: 3, author: 'carol', at: '2026-10-22T10:00:00Z' },
      { repo: 'ghe.example.test/acme/web', branch: 'feature/ABC-7-web', sha: 'w1', ahead: 1, author: 'Dave D', at: '2026-10-23T08:00:00Z' },
    ],
  );
  const first = found.get('ABC-7')![0]!;
  assert.deepEqual(first.commits!.map((c) => c.author), ['carol', 'old'], 'newest first');
  assert.equal(first.url, 'https://ghe.example.test/acme/api/tree/feature/ABC-7-x');
  assert.deepEqual(first.files, []);
  assert.deepEqual([first.ahead, first.behind, first.base], [3, 5, 'main']);
  assert.ok(!calls.some((c) => c.includes('ABC-999')), 'a branch for a ticket not on the board is not compared');
  assert.ok(traces.some((l) => /acme\/gone could not be read/.test(l)), 'a repository that cannot be read is skipped, with a trace line');

  // An unchanged branch head is not compared again; the default branch is read once.
  calls.length = 0;
  await s.scan(KEYS);
  assert.ok(!calls.some((c) => c.includes('/compare/')), calls.join('\n'));
  assert.ok(!calls.includes('repos/acme/api'));
  assert.deepEqual(await s.scan(new Set()), new Map());
});
