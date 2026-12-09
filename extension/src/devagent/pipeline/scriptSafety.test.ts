// The Checks step ran a repository's `build` script, which was its manual release (stash, version bump, fastlane).

import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runConfiguredChecks, type CheckRunner } from './checks.js';
import { readScripts, scriptRefusal, typecheckFor } from './scriptSafety.js';

const RELEASE = readScripts(JSON.stringify({
  scripts: {
    build: 'yarn prerelease && fastlane beta',
    'prerelease': 'git stash && npm version patch',
    test: 'jest',
    lint: 'eslint . && yarn run lint:types',
    'lint:types': 'tsc --noEmit',
    ci: 'run-s lint test build',
    prepush: 'echo',
  },
}))!;

test('a script that releases, or calls one that does, is never run as a check; the plain ones are', () => {
  assert.match(scriptRefusal('yarn run build', RELEASE)!, /'build' runs fastlane/);
  assert.match(scriptRefusal('yarn prerelease', RELEASE)!, /changes git/);
  assert.match(scriptRefusal('npm run ci', RELEASE)!, /run by 'ci'/, 'followed through run-s');
  assert.equal(scriptRefusal('yarn test', RELEASE), undefined);
  assert.equal(scriptRefusal('yarn run lint', RELEASE), undefined, 'lint calls lint:types, which is safe');
  assert.equal(scriptRefusal('cargo test', RELEASE), undefined, 'not a package script');
  // No readable package.json is no longer "nothing to check, run it": a package-script command is refused.
  assert.match(scriptRefusal('yarn run build', undefined)!, /could not be read/, 'no package.json: refused');
  const pre = readScripts(JSON.stringify({ scripts: { test: 'jest', pretest: 'npm version patch' } }))!;
  assert.match(scriptRefusal('npm test', pre)!, /'pretest'/, 'its pre hook runs too');
});

test('the typecheck is a typecheck script or the local tsc, never `build`', () => {
  const ts = { tsconfig: true, localTsc: true };
  assert.deepEqual(typecheckFor('yarn run build', RELEASE, ts, 'yarn'), { command: 'npx tsc --noEmit', note: "'build' is not a typecheck script, so it is not run as one; tsc --noEmit is" });
  const named = readScripts(JSON.stringify({ scripts: { build: 'x', 'type-check': 'tsc -p .' } }))!;
  assert.equal((typecheckFor('yarn run build', named, ts, 'yarn') as { command: string }).command, 'yarn run type-check');
  assert.equal((typecheckFor(undefined, named, ts, 'pnpm') as { command: string }).command, 'pnpm run type-check');
  assert.deepEqual(typecheckFor('yarn run type-check', named, ts), { command: 'yarn run type-check' });
  assert.deepEqual(typecheckFor('cargo build', RELEASE, ts), { command: 'cargo build' }, 'not a package script: kept');
  assert.match((typecheckFor('yarn run build', RELEASE, { tsconfig: true, localTsc: false }) as { skip: string }).skip, /no local tsc/);
  assert.equal(typecheckFor(undefined, RELEASE, { tsconfig: false, localTsc: false }), undefined);
});

test('the Checks step runs tsc instead of the release `build`, and never runs a refused script', async () => {
  const root = await fsp.mkdtemp(join(tmpdir(), 'jobs-scripts-'));
  try {
    await fsp.writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'git stash && fastlane beta', test: 'jest', lint: 'npm version patch' } }));
    await fsp.writeFile(join(root, 'tsconfig.json'), '{}');
    await fsp.writeFile(join(root, 'yarn.lock'), '');
    await fsp.mkdir(join(root, 'node_modules/typescript/bin'), { recursive: true });
    await fsp.writeFile(join(root, 'node_modules/typescript/bin/tsc'), '');
    const ran: string[] = [];
    const runner: CheckRunner = { run: async (command) => (ran.push(command), { code: 0, output: '', timedOut: false, ms: 1 }) };
    const res = await runConfiguredChecks({ typecheck: 'yarn run build', lint: ['yarn run lint'], suites: [{ kind: 'unit', command: 'yarn test' }], configured: true, source: 'x' }, root, runner, 1000);
    assert.deepEqual(ran, ['npx tsc --noEmit', 'yarn test']);
    assert.ok(res.ok);
    assert.match(res.text, /lint `yarn run lint`: refused \(the script 'lint' bumps a version or publishes/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('A typecheck fails the change only for errors in the files it touched; errors already elsewhere are said, not counted', async () => {
  const { sortTypeErrors } = await import('./checks.js');
  const out = ['src/old/a.ts(3,1): error TS2304: Cannot find name x.', 'src/places/Screen.tsx(12,5): error TS2345: bad arg.', 'src/old/b.ts:9:2 - error TS7006: any.', 'Found 3 errors.'].join('\n');
  assert.deepEqual(sortTypeErrors(out, ['src/places/Screen.tsx']), { mine: ['src/places/Screen.tsx(12,5): error TS2345: bad arg.'], others: 2 });
  assert.deepEqual(sortTypeErrors(out, ['src/other.ts']), { mine: [], others: 3 });
  assert.equal(sortTypeErrors('Error: Cannot find module', ['a.ts']), undefined, 'not a type error: it fails as before');
  const root = await fsp.mkdtemp(join(tmpdir(), 'jobs-tc-'));
  try {
    // `npm test` needs a package.json to read and `npx tsc` a local tsc, or the command is refused; the checkout has both.
    await fsp.writeFile(join(root, 'package.json'), '{"scripts":{"test":"jest"}}');
    await fsp.mkdir(join(root, 'node_modules/.bin'), { recursive: true });
    await fsp.writeFile(join(root, 'node_modules/.bin/tsc'), '');
    const runner: CheckRunner = { run: async (c) => (c.startsWith('npx tsc') ? { code: 2, output: out, timedOut: false, ms: 1 } : { code: 0, output: '', timedOut: false, ms: 1 }) };
    const ok = await runConfiguredChecks({ typecheck: 'npx tsc --noEmit', test: 'npm test', source: 'x' }, root, runner, 1000, { changed: ['src/other.ts'] });
    assert.ok(ok.ok, ok.text);
    assert.match(ok.text, /no error in the changed files \(3 already elsewhere in the repository, not counted\)/);
    const bad = await runConfiguredChecks({ typecheck: 'npx tsc --noEmit', source: 'x' }, root, runner, 1000, { changed: ['src/places/Screen.tsx'] });
    assert.equal(bad.ok, false);
    assert.match(bad.failure!.detail, /found 1 error\(s\) in the files this change touched \(and 2 already elsewhere, not counted\):\nsrc\/places\/Screen\.tsx/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
