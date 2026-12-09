// FX5: with `gh` as the transport, the PR listing is ONE `gh api graphql` call per repo (paged), on the repo's own host, behind a strict read-only allow-list.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusalFor } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { PrSource, repoTargets } from '../viewers/prSource.js';
import type { GhApiPort } from '../inbox/ghApi.js';
import { GhGraphqlPort } from './ghGraphql.js';
import { OPEN_PRS_QUERY } from './queries.js';

const node = (n: number) => ({ id: `PR${n}`, number: n, title: `t${n}`, url: `https://x/${n}`, createdAt: '2026-10-01T00:00:00Z', isDraft: false, headRefName: `b${n}`, headRefOid: `sha${n}`, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', author: { login: 'ann' } });
const page = (nums: number[], next?: string) => JSON.stringify({ data: { viewer: { login: 'me' }, repository: { pullRequests: { pageInfo: { hasNextPage: !!next, endCursor: next ?? null }, nodes: nums.map(node) } } } });

function runner(answer: (args: string[]) => string): { r: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    r: { run: async (_c: string, args: string[]) => (calls.push(args), { code: 0, stdout: answer(args), stderr: '' }) } as unknown as CommandRunner,
  };
}
const REST = { get: async () => { throw new Error('REST must not be used'); } } as unknown as GhApiPort;

test('N repos make N gh calls (and one more per extra page), each on the repo host, never ~6 REST calls per PR', async () => {
  const { r, calls } = runner((args) => (args.includes('after=CUR1') ? page([3]) : args.some((a) => a.endsWith('/r0') || a === 'name=r0') ? page([1, 2], 'CUR1') : page([9])));
  const source = new PrSource({ apiFor: () => REST, github: new GhGraphqlPort(r, undefined) });
  const { listing } = await source.list(repoTargets(['ghe.example.test/acme/r0', 'ghe2.example.test/acme/r1', 'ghe.example.test/acme/r2']));
  assert.equal(calls.length, 4, '3 repos + 1 extra page');
  assert.deepEqual(listing.groups.map((g) => g.rows.length), [3, 1, 1]);
  assert.deepEqual(calls.map((c) => c[c.indexOf('--hostname') + 1]).sort(), ['ghe.example.test', 'ghe.example.test', 'ghe.example.test', 'ghe2.example.test']);
  const restCallsBefore = listing.groups.reduce((n, g) => n + 1 + 6 * g.rows.length, 0);
  assert.ok(restCallsBefore > calls.length * 3, `before: ${restCallsBefore} REST calls, after: ${calls.length}`);
});

test('a gh failure is a readable error for that repo only', async () => {
  const { r } = runner(() => '');
  await assert.rejects(new GhGraphqlPort(r, undefined).listOpenPrs({ host: 'ghe.example.test', slug: 'acme/x' }), /gh api graphql failed/);
});

const listing = (over: string[] = []) => ['api', 'graphql', '--hostname', 'ghe.example.test', '-f', `query=${OPEN_PRS_QUERY}`, '-F', 'owner=acme', '-F', 'name=widget-api', ...over];

test('allow-list: the listing query passes, in both directions', () => {
  assert.equal(refusalFor('gh', listing()), undefined);
  assert.equal(refusalFor('gh', listing(['-F', 'after=Y3Vyc29yOnYy'])), undefined);
  // refused
  const mutation = listing();
  mutation[5] = 'query=mutation($id:ID!){mergePullRequest(input:{pullRequestId:$id}){clientMutationId}}';
  assert.match(refusalFor('gh', mutation) ?? '', /graphql/);
  const riding = listing();
  riding[5] = `query=${OPEN_PRS_QUERY}\nmutation M{deleteRepository{clientMutationId}}`;
  assert.match(refusalFor('gh', riding) ?? '', /graphql/);
  const alien = listing();
  alien[5] = 'query=query{viewer{login}}';
  assert.match(refusalFor('gh', alien) ?? '', /graphql/);
  assert.match(refusalFor('gh', listing(['-F', 'after=@/etc/passwd'])) ?? '', /graphql/);
  assert.match(refusalFor('gh', listing(['-X', 'POST'])) ?? '', /graphql/);
  assert.match(refusalFor('gh', listing().map((a) => (a === 'owner=acme' ? 'owner=@secret' : a))) ?? '', /graphql/);
  assert.match(refusalFor('gh', listing().map((a) => (a === 'ghe.example.test' ? '--evil' : a))) ?? '', /graphql/);
});
