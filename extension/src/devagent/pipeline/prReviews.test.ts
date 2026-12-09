//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planPrompt } from './plan.js';
import { prReviewBlocks, type PrReviewPorts } from './prReviews.js';

const user = (login: string) => ({ login });
const ports = (over: Partial<PrReviewPorts> = {}): PrReviewPorts => ({
  search: async () => [
    { repo: 'ghe.example.test/acme/app', number: 307, title: '[ABC-9] app part' },
    { repo: 'ghe.example.test/acme/web', number: 147, title: '[ABC-9] web part' },
    { repo: 'ghe.example.test/acme/ops', number: 71, title: '[ABC-9] ops part' },
  ],
  me: async () => 'alice-dev',
  comments: async (repo) =>
    repo.endsWith('/app')
      ? [
          { id: 1, path: 'src/a.ts', line: 4, user: user('rita'), body: 'Why was this route dropped?' },
          { id: 2, in_reply_to_id: 1, user: user('alice-dev'), body: 'Will restore it.' },
          { id: 3, path: 'src/b.ts', user: user('rita'), body: 'Use the shared helper.' },
        ]
      : [],
  reviews: async (repo) =>
    repo.endsWith('/web') ? [{ user: user('rita'), state: 'CHANGES_REQUESTED', body: 'The e2e suite must not hit the live backend.' }, { user: user('sam'), state: 'APPROVED', body: '' }] : repo.endsWith('/app') ? [{ user: user('rita'), state: 'CHANGES_REQUESTED', body: 'See the comments.' }] : [],
  ...over,
});

test('one block per open pull request with comments waiting on me: my answered thread and an empty approval are not; a PR with nothing waiting has no block', async () => {
  const blocks = await prReviewBlocks('ABC-9', ports());
  assert.deepEqual(blocks.map((b) => [b.source, b.ref]), [['pr-reviews', 'acme/app#307'], ['pr-reviews', 'acme/web#147']]);
  assert.equal(blocks[0]!.title, 'acme/app#307 [ABC-9] app part: 2 review comment(s) waiting, 1 asking for changes');
  assert.match(blocks[0]!.text, /1\. Review by rita \(changes requested\): See the comments\.\n2\. Comment 3 by rita on src\/b\.ts: Use the shared helper\./);
  assert.doesNotMatch(blocks[0]!.text, /route dropped/, 'the thread I answered last is not waiting on me');
  assert.match(blocks[1]!.text, /must not hit the live backend/);
});

test('GitHub that cannot be read, or one pull request that cannot: no block for it, never a throw', async () => {
  assert.deepEqual(await prReviewBlocks('ABC-9', ports({ search: async () => { throw new Error('offline'); } })), []);
  const traces: string[] = [];
  const out = await prReviewBlocks('ABC-9', ports({ reviews: async (repo) => { if (repo.endsWith('/app')) throw new Error('HTTP 502'); return []; } }), (l) => traces.push(l));
  assert.deepEqual(out, []);
  assert.match(traces[0]!, /the reviews of acme\/app#307 could not be read: HTTP 502/);
});

test('a secret in a review comment is redacted before it reaches a prompt', async () => {
  const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
  const [b] = await prReviewBlocks('ABC-9', ports({ search: async () => [{ repo: 'h/o/r', number: 1, title: 't' }], comments: async () => [{ id: 9, path: 'x', user: user('rita'), body: `token ${token}` }], reviews: async () => [] }));
  assert.ok(!b!.text.includes(token));
  assert.ok(b!.flags.includes('secret-redacted'));
});

test('address-review mode: the plan prompt says the implementation exists and asks for one change per comment; without reviews it is unchanged', () => {
  const base = { key: 'ABC-9', title: 't', description: 'd', research: 'r', criteria: ['c'], files: [], repos: ['acme/app'] };
  const plain = planPrompt(base);
  assert.doesNotMatch(plain, /ADDRESS-REVIEW MODE/);
  const p = planPrompt({ ...base, addressReviews: 2 });
  assert.match(p, /ADDRESS-REVIEW MODE: the ticket is implemented on 2 open pull request\(s\)/);
  assert.match(p, /Do not plan the implementation again\. Plan one change per review comment/);
  assert.match(p, /either Fix \(what, in which file\) or Reply/);
});
