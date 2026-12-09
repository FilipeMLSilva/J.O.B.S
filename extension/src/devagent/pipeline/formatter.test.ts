// The formatter during Development, on the CHANGED files only, through the F1a script inspector.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CheckRun, CheckRunner } from './checks.js';
import { parseProfileCommands } from './checks.js';
import { createFormatter, type FormatDeps } from './formatter.js';
import { readScripts, type InspectEnv } from './scriptInspect.js';

const noFiles: InspectEnv = { pkgAt: () => undefined, hasPkg: () => true, read: () => undefined, localBin: () => false, workspaces: () => undefined };

const withScripts: InspectEnv = { ...noFiles, pkgAt: (d) => (d === '' ? readScripts('{"scripts":{"format":"prettier --write ."}}') : undefined), localBin: () => true };

function rig(o: { profile?: string; bins?: string[]; code?: number; pkg?: boolean } = {}) {
  const lines: { line: string; cwd: string }[] = [];
  const runner: CheckRunner = { run: async (line, cwd): Promise<CheckRun> => (lines.push({ line, cwd }), { code: o.code ?? 0, output: o.code ? 'boom: parse error' : '', timedOut: false, ms: 1 }) };
  const deps: FormatDeps = { profileFormat: async () => o.profile, runner, hasLocalBin: (_cwd, name) => (o.bins ?? []).includes(name), inspect: () => (o.pkg ? withScripts : noFiles) };
  return { f: createFormatter(deps), lines };
}

test('M5: with no format key and prettier installed locally it runs prettier --write on the changed files only, through npx --no-install (never a download)', async () => {
  const r = rig({ bins: ['prettier'] });
  const out = await r.f.format({ cwd: '/w', files: ['src/a.ts', 'src/b.ts'] });
  assert.equal(out.status, 'formatted');
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0]!.line, 'npx --no-install prettier --write --ignore-unknown "src/a.ts" "src/b.ts"');
  assert.equal(r.lines[0]!.cwd, '/w');
  assert.deepEqual(out.files, ['src/a.ts', 'src/b.ts']);
});

test('M5: no format key and no prettier: eslint --fix when installed locally; with neither nothing runs', async () => {
  const e = rig({ bins: ['eslint'] });
  await e.f.format({ cwd: '/w', files: ['a.ts'] });
  assert.equal(e.lines[0]!.line, 'npx --no-install eslint --fix "a.ts"');
  const both = rig({ bins: ['eslint', 'prettier'] });
  await both.f.format({ cwd: '/w', files: ['a.ts'] });
  assert.match(both.lines[0]!.line, /prettier/, 'prettier first');
  const none = rig();
  const out = await none.f.format({ cwd: '/w', files: ['a.ts'] });
  assert.equal(none.lines.length, 0);
  assert.equal(out.status, 'none');
  assert.match(out.note, /no formatter/i);
});

test('M5: `format: none` disables it, even with prettier installed; no changed files runs nothing', async () => {
  const r = rig({ profile: 'none', bins: ['prettier'] });
  const out = await r.f.format({ cwd: '/w', files: ['a.ts'] });
  assert.equal(r.lines.length, 0);
  assert.equal(out.status, 'none');
  assert.match(out.note, /format: none/);
  const empty = rig({ bins: ['prettier'] });
  assert.equal((await empty.f.format({ cwd: '/w', files: [] })).status, 'nothing');
  assert.equal(empty.lines.length, 0);
});

test('M5: a profile formatter command runs on the changed files; npm run gets `--`', async () => {
  const r = rig({ profile: 'biome format --write' });
  await r.f.format({ cwd: '/w', files: ['a.ts'] });
  assert.equal(r.lines[0]!.line, 'biome format --write "a.ts"');
  const n = rig({ profile: 'npm run format', pkg: true });
  await n.f.format({ cwd: '/w', files: ['a.ts'] });
  assert.equal(n.lines[0]!.line, 'npm run format -- "a.ts"');
});

test('M5: an unsafe formatter is refused by the F1a inspector and never runs (git, version, release, publish)', async () => {
  for (const bad of ['git stash && prettier --write', 'npm version patch', 'npm publish', 'semantic-release', 'git -C . push']) {
    const r = rig({ profile: bad });
    const out = await r.f.format({ cwd: '/w', files: ['a.ts'] });
    assert.equal(out.status, 'refused', bad);
    assert.equal(r.lines.length, 0, bad);
    assert.match(out.note, /refused/i);
  }
});

test('M5: a file name with shell characters is left out of the command; a failing formatter is reported and the change stays as written', async () => {
  const r = rig({ bins: ['prettier'] });
  const out = await r.f.format({ cwd: '/w', files: ['ok.ts', 'bad";rm -rf x.ts', 'x$(y).ts'] });
  assert.equal(r.lines[0]!.line, 'npx --no-install prettier --write --ignore-unknown "ok.ts"');
  assert.match(out.note, /2 file\(s\) with shell characters/);
  const f = rig({ bins: ['prettier'], code: 2 });
  const failed = await f.f.format({ cwd: '/w', files: ['a.ts'] });
  assert.equal(failed.status, 'failed');
  assert.match(failed.note, /parse error/);
});

test('M5: the repo profile `format:` key is read (and `format: none` too)', () => {
  assert.deepEqual(parseProfileCommands('---\nbuild: yarn tsc\nformat: prettier --write\n---\nbody'), { build: 'yarn tsc', format: 'prettier --write' });
  assert.deepEqual(parseProfileCommands('---\nformat: none\n---\n'), { format: 'none' });
  assert.deepEqual(parseProfileCommands('---\nbuild: x\n---\n'), { build: 'x' });
});
