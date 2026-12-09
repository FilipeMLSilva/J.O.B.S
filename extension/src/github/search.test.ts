// C3: `gh search prs <KEY> --state open` on each signed-in host, as a strict read shape, and its failure is an empty answer.
import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardedRunner, refusalFor } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { Gh, searchArgs } from './gh.js';

test('C3 the allow-list admits gh search prs in ONE read shape and nothing else of gh search', () => {
  assert.deepEqual(searchArgs('ABC-1'), ['search', 'prs', 'ABC-1', '--state', 'open', '--json', 'number,title,url,repository', '--limit', '50']);
  assert.equal(refusalFor('gh', searchArgs('ABC-1')), undefined);
  const bad: string[][] = [
    ['search', 'prs', 'ABC-1', '--state', 'all', '--json', 'number,title,url,repository', '--limit', '50'],
    ['search', 'prs', 'ABC-1', '--state', 'open', '--json', 'number,title,url,repository,body', '--limit', '50'],
    ['search', 'prs', 'ABC-1', '--state', 'open', '--json', 'number,title,url,repository', '--limit', '500'],
    ['search', 'prs', 'ABC-1', '--state', 'open', '--json', 'number,title,url,repository', '--limit', '0'],
    ['search', 'prs', '--web', '--state', 'open', '--json', 'number,title,url,repository', '--limit', '50'],
    ['search', 'prs', 'abc 1', '--state', 'open', '--json', 'number,title,url,repository', '--limit', '50'],
    ['search', 'prs', 'org:acme', '--state', 'open', '--json', 'number,title,url,repository', '--limit', '50'],
    ['search', 'repos', 'ABC-1', '--state', 'open', '--json', 'number,title,url,repository', '--limit', '50'],
    ['search', 'code', 'ABC-1'],
    [...searchArgs('ABC-1'), '--web'],
    ['search'],
  ];
  for (const a of bad) assert.ok(refusalFor('gh', a), a.join(' '));
});

test('C3 Gh.searchPrs asks on the host (GH_HOST), qualifies the repos with it, and any failure is an empty answer', async () => {
  const seen: { args: string[]; env?: Record<string, string> | undefined }[] = [];
  let reply = { code: 0, stdout: JSON.stringify([{ number: 7, title: '[ABC-1] mobile', url: 'https://ghe2.example.test/acme/widget-mobile/pull/7', repository: { nameWithOwner: 'acme/widget-mobile' } }, { number: 'x' }, { number: 8, repository: { nameWithOwner: '../evil' } }]), stderr: '' };
  const inner: CommandRunner = { run: async (_c, args, opts) => (seen.push({ args, env: opts?.env }), reply) };
  const gh = new Gh({ runner: new GuardedRunner(inner) });
  const hits = await gh.searchPrs('ABC-1', 'ghe2.example.test');
  assert.deepEqual(hits.map((h) => `${h.repo}#${h.number} ${h.title}`), ['ghe2.example.test/acme/widget-mobile#7 [ABC-1] mobile']);
  assert.deepEqual(seen[0]!.env, { GH_HOST: 'ghe2.example.test' });
  reply = { code: 1, stdout: '', stderr: 'unknown command "search"' };
  assert.deepEqual(await gh.searchPrs('ABC-1', 'ghe2.example.test'), []);
  reply = { code: 0, stdout: 'not json', stderr: '' };
  assert.deepEqual(await gh.searchPrs('ABC-1', 'ghe2.example.test'), []);
  assert.deepEqual(await gh.searchPrs('not a key', 'ghe2.example.test'), [], 'a refused shape is an empty answer, not a crash');
});

test('C3 searchAllHosts asks every signed-in host once and merges the answers', async () => {
  const hostsAsked: string[] = [];
  const inner: CommandRunner = {
    run: async (_c, args, opts) => {
      if (args[0] === 'auth') return { code: 0, stdout: '', stderr: 'ghe.example.test\n  ✓ Logged in to ghe.example.test account alice-dev (keyring)\nghe2.example.test\n  ✓ Logged in to ghe2.example.test account alice-dev (keyring)\n' };
      hostsAsked.push(opts?.env?.GH_HOST ?? '');
      return { code: 0, stdout: JSON.stringify([{ number: hostsAsked.length, title: 't', repository: { nameWithOwner: 'acme/r' } }]), stderr: '' };
    },
  };
  const gh = new Gh({ runner: new GuardedRunner(inner) });
  const hits = await gh.searchAllHosts('ABC-1');
  assert.deepEqual(hostsAsked.sort(), ['ghe.example.test', 'ghe2.example.test']);
  assert.equal(hits.length, 2);
});
