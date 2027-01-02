import assert from 'node:assert/strict';
import test from 'node:test';
import { ghAsk, ghTurn } from './gh.js';
import { background, Pace } from './pace.js';

test('a gh command stands in the line of the GitHub it asks', () => {
  assert.deepEqual(ghAsk(['api', 'graphql', '--hostname', 'ghe.test'], {}), { service: 'github', host: 'ghe.test', resource: 'graphql' });
  assert.deepEqual(ghAsk(['pr', 'view', '1', '-R', 'ghe.test/o/r'], {}), { service: 'github', host: 'ghe.test', resource: 'graphql' });
  assert.deepEqual(ghAsk(['api', 'repos/o/r'], { GH_HOST: 'x.test' }), { service: 'github', host: 'x.test', resource: 'core' });
  assert.deepEqual(ghAsk(['search', 'prs', 'x'], {}), { service: 'github', host: 'github.com', resource: 'search' });
  assert.equal(ghAsk(['auth', 'token'], {}), undefined);
});

test('a limit gh met: the person is told, the background goes on by itself, and what may not be repeated is not', async () => {
  const make = (): Pace => new Pace({ rules: () => ({ atOnce: 2, perMinute: 99, writeGapMs: 0 }), random: () => 0, now: (() => { let t = 0; return () => (t += 20_000); })(), after: (_ms, fn) => { const x = setImmediate(fn); return () => clearImmediate(x); } });
  let n = 0;
  const run = async () => (++n === 1 ? { code: 1, stdout: '', stderr: 'API rate limit exceeded' } : { code: 0, stdout: 'ok', stderr: '' });
  const p = make();
  assert.equal((await ghTurn(['api', 'user'], true, run, p)).code, 1);
  const told = await ghTurn(['api', 'user'], true, run, new Pace({ rules: () => ({ atOnce: 1, perMinute: 9, writeGapMs: 0 }), now: () => 0, share: { read: () => ({ 'github:github.com': 60_000 }), write: () => undefined } }));
  assert.match(told.stderr, /rate limit.*slow down/);
  assert.equal(n, 1, 'nothing was asked');
  n = 0;
  assert.equal((await background({ what: 'A-1' }, () => ghTurn(['api', 'user'], true, run, make()))).stdout, 'ok');
  n = 0;
  assert.equal((await background({ what: 'A-1' }, () => ghTurn(['pr', 'create'], false, run, make()))).code, 1);
});
