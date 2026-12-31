import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baseRef } from './diffBase.js';

const git = (refs: string[], head?: string) => async (args: string[]) => (args[0] === 'symbolic-ref' ? head : refs.includes(args.at(-1)!) ? 'abc' : undefined);

test('origin/HEAD wins; without it a master repository is compared with master, and a clone with no remote ref with its own branch', async () => {
  assert.equal(await baseRef(git(['origin/main'], 'origin/release')), 'origin/release');
  assert.equal(await baseRef(git(['origin/master', 'master'])), 'origin/master');
  assert.equal(await baseRef(git(['master'])), 'master');
});
