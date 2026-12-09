// The script-safety check fails closed and follows what a script reaches. Every bypass the 2.4.4 probe found is refused;
// the safe shapes still run (two-way). Driven through `runConfiguredChecks`, the path the Checks step takes.

import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runConfiguredChecks, type CheckRunner } from './checks.js';

interface Case {
  name: string;
  command: string;
  /** package.json text (an object is stringified). */
  pkg?: Record<string, unknown> | string;
  files?: Record<string, string>;
}

async function run(c: Case): Promise<{ ran: string[]; text: string }> {
  const root = await fsp.mkdtemp(join(tmpdir(), 'jobs-insp-'));
  try {
    if (c.pkg !== undefined) await fsp.writeFile(join(root, 'package.json'), typeof c.pkg === 'string' ? c.pkg : JSON.stringify(c.pkg));
    for (const [rel, text] of Object.entries(c.files ?? {})) {
      await fsp.mkdir(dirname(join(root, rel)), { recursive: true });
      await fsp.writeFile(join(root, rel), text);
    }
    const ran: string[] = [];
    const runner: CheckRunner = { run: async (command) => (ran.push(command), { code: 0, output: '', timedOut: false, ms: 1 }) };
    const res = await runConfiguredChecks({ test: c.command, source: 'x' }, root, runner, 1000);
    return { ran, text: res.text };
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

const S = (scripts: Record<string, string>, extra: Record<string, unknown> = {}) => ({ scripts, ...extra });

const REFUSED: Case[] = [
  { name: '2.5.6 review A-13: python -X dev -m of a module the check cannot read', command: 'npm run b', pkg: S({ b: 'python -X dev -m release_tool' }) },
  { name: '2.5.6 review A-13: python -W ignore -m of a module the check cannot read', command: 'npm run b', pkg: S({ b: 'python3 -W ignore -m release_tool --publish' }) },
  { name: 'direct git stash', command: 'yarn run build', pkg: S({ build: 'git stash && fastlane ios int' }) },
  { name: 'shell file', command: 'yarn run build', pkg: S({ build: './scripts/release.sh' }), files: { 'scripts/release.sh': '#!/bin/sh\ngit stash\nfastlane beta\n' } },
  { name: 'shell file that calls another file', command: 'yarn run build', pkg: S({ build: 'bash scripts/a.sh' }), files: { 'scripts/a.sh': 'sh scripts/b.sh\n', 'scripts/b.sh': 'git push origin HEAD\n' } },
  { name: 'node file', command: 'npm run build', pkg: S({ build: 'node tools/release.js' }), files: { 'tools/release.js': "require('child_process').execSync('git push')\n" } },
  { name: 'make', command: 'npm run build', pkg: S({ build: 'make release' }), files: { Makefile: 'release:\n\tgit push\n' } },
  { name: 'make through a prerequisite', command: 'make check', pkg: S({}), files: { Makefile: 'check: ship\n\techo ok\nship:\n\t@git tag v1\n' } },
  { name: 'chained', command: 'npm run lint', pkg: S({ lint: 'eslint . && git push origin HEAD' }) },
  { name: 'git -C push', command: 'npm test', pkg: S({ test: 'git -C . push' }) },
  { name: 'git -c k=v push', command: 'npm test', pkg: S({ test: 'git -c user.name=x push' }) },
  { name: 'npm test shorthand', command: 'npm run check', pkg: S({ check: 'npm test', test: 'git commit -am x' }) },
  { name: 'pnpm shorthand', command: 'npm run check', pkg: S({ check: 'pnpm build', build: 'git reset --hard' }) },
  { name: 'yarn shorthand', command: 'npm run check', pkg: S({ check: 'yarn release', release: 'git tag v1' }) },
  { name: 'npx eas-cli (not installed)', command: 'npm run b', pkg: S({ b: 'npx eas-cli build --platform ios' }) },
  { name: 'yarn workspace', command: 'yarn workspace app build', pkg: S({}, { workspaces: ['app'] }), files: { 'app/package.json': JSON.stringify({ name: 'app', scripts: { build: 'git stash' } }) } },
  { name: 'pnpm -r run', command: 'pnpm -r run build', pkg: S({}), files: { 'pnpm-workspace.yaml': "packages:\n  - 'app'\n", 'app/package.json': JSON.stringify({ name: 'app', scripts: { build: 'git stash' } }) } },
  { name: 'pnpm --filter', command: 'pnpm --filter app run build', pkg: S({}), files: { 'pnpm-workspace.yaml': "packages:\n  - 'app'\n", 'app/package.json': JSON.stringify({ name: 'app', scripts: { build: 'git stash' } }) } },
  { name: 'npm --prefix', command: 'npm --prefix app run build', pkg: S({}), files: { 'app/package.json': JSON.stringify({ scripts: { build: 'git stash' } }) } },
  { name: 'env prefix', command: 'CI=1 yarn build', pkg: S({ build: 'git stash' }) },
  { name: 'bash -c', command: 'npm run b', pkg: S({ b: 'bash -c "git push"' }) },
  { name: 'hook postbuild', command: 'npm run build', pkg: S({ build: 'tsc', postbuild: 'git push' }) },
  { name: 'prepare lifecycle', command: 'npm test', pkg: S({ test: 'jest', prepare: 'git push' }) },
  { name: 'gradlew', command: 'npm run b', pkg: S({ b: './gradlew assembleRelease' }) },
  { name: 'gradlew as the check itself', command: './gradlew assembleRelease', pkg: S({}) },
  { name: 'expo publish', command: 'npm run b', pkg: S({ b: 'expo publish' }) },
  { name: 'yarn version', command: 'npm run b', pkg: S({ b: 'yarn version --patch' }) },
  { name: 'unreadable package.json', command: 'yarn build', pkg: '{bad json' },
  { name: 'unknown script', command: 'yarn nothere', pkg: S({ a: 'x' }) },
  { name: 'a file the script calls cannot be read', command: 'yarn build', pkg: S({ build: './scripts/missing.sh' }) },
  { name: 'a make target that is not there', command: 'make release', pkg: S({}), files: { Makefile: 'test:\n\tjest\n' } },
  { name: 'make with no Makefile', command: 'make test', pkg: S({}) },
  { name: 'npx of a package that is not installed', command: 'npx foo typecheck', pkg: S({}) },
  { name: 'make as the check itself, git in the recipe', command: 'make typecheck', pkg: S({}), files: { Makefile: 'typecheck:\n\tgit stash\n\ttsc --noEmit\n' } },
];

const SAFE: Case[] = [
  { name: 'plain test script', command: 'yarn test', pkg: S({ test: 'jest' }) },
  { name: 'lint that calls another safe script', command: 'npm run lint', pkg: S({ lint: 'eslint . && yarn run lint:types', 'lint:types': 'tsc --noEmit' }) },
  { name: 'a script that calls a safe shell file', command: 'yarn build', pkg: S({ build: './scripts/build.sh' }), files: { 'scripts/build.sh': '#!/bin/sh\nset -e\ntsc -p .\necho done\n' } },
  { name: 'make with a safe recipe', command: 'make test', pkg: S({}), files: { Makefile: '.PHONY: test\ntest: lint\n\tjest\nlint:\n\t@eslint .\n' } },
  { name: 'env prefix on a safe script', command: 'CI=1 yarn test', pkg: S({ test: 'jest' }) },
  { name: 'no package.json at all: a package manager has no script to run', command: 'yarn test', files: {} },
  { name: 'cargo is not a package script', command: 'cargo test --workspace', files: {} },
  { name: 'npx of an installed tool', command: 'npx tsc --noEmit', pkg: S({}), files: { 'node_modules/.bin/tsc': '' } },
  { name: 'pnpm -r run on safe workspaces', command: 'pnpm -r run test', pkg: S({}), files: { 'pnpm-workspace.yaml': "packages:\n  - 'app'\n", 'app/package.json': JSON.stringify({ name: 'app', scripts: { test: 'jest' } }) } },
  { name: 'yarn workspace on a safe script', command: 'yarn workspace app test', pkg: S({}, { workspaces: ['app'] }), files: { 'app/package.json': JSON.stringify({ name: 'app', scripts: { test: 'jest' } }) } },
  { name: 'a node script whose lines contain slashes and requires is JavaScript, not shell (headless field case)', command: 'npm test', pkg: S({ test: 'node check.js' }), files: { 'check.js': "require('./src/health.js');\nconst a = require('./a/b');\nif (a) process.exit(0);\n" } },
  { name: 'a python script is read as text, not as shell', command: 'python tools/check.py', pkg: S({}), files: { 'tools/check.py': "import os\nprint(os.path.join('a/b', 'c'))\n" } },
  { name: '2.5.6 review A-13: python -X dev -m pytest is a test tool', command: 'npm run b', pkg: S({ b: 'python -X dev -m pytest' }) },
  { name: 'node file that is safe', command: 'node tools/check.js', pkg: S({}), files: { 'tools/check.js': "console.log('ok')\n" } },
  { name: 'safe prepare and hooks', command: 'npm test', pkg: S({ test: 'jest', pretest: 'tsc --noEmit', prepare: 'husky install' }) },
];

for (const c of REFUSED) {
  test(`S1: refused, with the reason: ${c.name}`, async () => {
    const r = await run(c);
    assert.deepEqual(r.ran, [], `must not run: ${r.text}`);
    assert.match(r.text, /refused \(/);
  });
}
for (const c of SAFE) {
  test(`S1: still runs: ${c.name}`, async () => {
    const r = await run(c);
    assert.deepEqual(r.ran, [c.command], r.text);
  });
}

test('A suite that failed in Tests on this same change fails Checks without running again; lint still runs', async () => {
  const root = await fsp.mkdtemp(join(tmpdir(), 'jobs-insp-'));
  try {
    await fsp.writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint src', 'test:ci': 'jest --ci' } }));
    const ran: string[] = [];
    const runner: CheckRunner = { run: async (command) => (ran.push(command), { code: 0, output: '', timedOut: false, ms: 1 }) };
    const res = await runConfiguredChecks({ configured: true, lint: ['yarn lint'], suites: [{ kind: 'unit', command: 'yarn test:ci' }], source: 'x' }, root, runner, 1000, { failedSuites: new Map([['yarn test:ci', 'unit `yarn test:ci` exited with code 1']]) });
    assert.equal(res.ok, false);
    assert.deepEqual(ran, ['yarn lint']);
    assert.match(res.failure!.detail, /failed in the Tests step on this same change \(not run again\)/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
