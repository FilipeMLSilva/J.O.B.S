// The green-test stamp (scripts/test-stamp.mjs): `jobs verify` reuses a green `npm test` ONLY when the stamp's hash equals the tree's hash.
// Two-way: every covered file changes the hash, every output folder does not; a missing, corrupt, failed or stale stamp is never reused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import './testEnv.js';
// @ts-expect-error a plain .mjs script with no type declarations
import { checkStamp, listCovered, parseCounts, readStamp, stampPath, treeHash, writeStamp } from '../../scripts/test-stamp.mjs';

const realRoot = path.resolve(__dirname, '..', '..');
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-stamp-'));
const put = (root: string, rel: string, text = `${rel}\n`): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

/** A small tree with one file of every covered kind and one in every excluded place. */
function fakeTree(): string {
  const root = scratch();
  for (const rel of [
    'extension/src/a.ts',
    'extension/src/a.test.ts',
    'extension/test/regression/b.test.ts',
    'extension/test-fixtures/mock-mcp/server.js',
    'extension/package.json',
    'extension/package-lock.json',
    'extension/tsconfig.json',
    'extension/scripts/build.mjs',
    'extension/CHANGELOG.md',
    'headless/src/cli.ts',
    'headless/test/x.test.ts',
    'headless/package.json',
    'headless/bin/jobs.mjs',
    'scripts/with-data-tmp.mjs',
    'contracts/jira.jsonl',
    'jobs-core/src/main.rs',
    'jobs-core/Cargo.toml',
    'Cargo.lock',
    'Cargo.toml',
    'HUMAN-CHECKLIST.md',
  ])
    put(root, rel);
  return root;
}
const EXCLUDED_PLACES = ['target/debug/x.rs', 'extension/dist/extension.js', 'extension/out/a.js', 'extension/bin/win32-x64/jobs-core.exe', 'extension/node_modules/m/index.js', 'extension/e2e-output/r.png', 'headless/node_modules/m/i.js', 'headless/dist/p.tgz', 'sandbox/runs/1/log.txt', 'mutants.out/log', 'STATUS.md', 'HANDOVER.md', 'TODO-2.4.0.md', 'extension/old.vsix'];

test('the hash changes when any covered file changes, is added, or is removed', () => {
  const root = fakeTree();
  try {
    const files: string[] = listCovered(root);
    assert.equal(files.length, 20, files.join(', '));
    const base = treeHash(root);
    assert.equal(treeHash(root), base, 'stable');
    for (const rel of files) {
      const p = path.join(root, rel);
      const before = fs.readFileSync(p);
      fs.writeFileSync(p, Buffer.concat([before, Buffer.from('x')]));
      assert.notEqual(treeHash(root), base, `editing ${rel} must change the hash`);
      fs.writeFileSync(p, before);
      assert.equal(treeHash(root), base, `restoring ${rel} restores the hash`);
    }
    put(root, 'extension/src/new.ts');
    assert.notEqual(treeHash(root), base, 'a new file changes the hash');
    fs.rmSync(path.join(root, 'extension/src/new.ts'));
    fs.rmSync(path.join(root, 'extension/src/a.ts'));
    assert.notEqual(treeHash(root), base, 'a removed file changes the hash');
    put(root, 'extension/src/a.ts');
    assert.equal(treeHash(root), base);
    // a rename with the same content is a change too (the name is part of the hash)
    fs.renameSync(path.join(root, 'extension/src/a.ts'), path.join(root, 'extension/src/c.ts'));
    assert.notEqual(treeHash(root), base, 'a rename changes the hash');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('outputs, the sandbox, mutation output and root notes do not change the hash', () => {
  const root = fakeTree();
  try {
    const base = treeHash(root);
    for (const rel of EXCLUDED_PLACES) put(root, rel);
    assert.equal(treeHash(root), base, 'only outputs were added');
    for (const rel of EXCLUDED_PLACES) put(root, rel, 'changed\n');
    assert.equal(treeHash(root), base);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('on the real tree: everything a test can read is covered, no output folder is', () => {
  const files = listCovered(realRoot) as string[];
  for (const must of ['extension/src/testEnv.ts', 'extension/package.json', 'extension/package-lock.json', 'extension/tsconfig.json', 'extension/test/tsconfig.json', 'extension/scripts/build.mjs', 'headless/package.json', 'headless/src/cli.ts', 'scripts/test-stamp.mjs', 'scripts/with-data-tmp.mjs', 'Cargo.lock', 'jobs-core/src/main.rs', 'HUMAN-CHECKLIST.md'])
    assert.ok(files.includes(must), `${must} must be covered`);
  assert.ok(files.some((f) => f.startsWith('contracts/')), 'the recorded contracts are covered');
  assert.ok(files.some((f) => f.startsWith('extension/test-fixtures/')), 'the fixtures are covered');
  for (const f of files) assert.ok(!/^(target|dist|sandbox|mutants\.out|extension\/(dist|out|bin|e2e-output|test-output)|headless\/dist)\/|node_modules/.test(f), `${f} is an output and must not be covered`);
  assert.equal(treeHash(realRoot), treeHash(realRoot), 'the real tree hashes the same twice');
});

function stampFor(root: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { hash: treeHash(root), at: '2026-11-15T10:00:00.000Z', seconds: 431, extension: { pass: 10, fail: 0, tests: 10 }, headless: { pass: 3, fail: 0, tests: 3 }, ...over };
}

test('a stamp is reused only when it is green and its hash equals the tree', () => {
  const root = fakeTree();
  const dir = scratch();
  const file = path.join(dir, 'stamp.json');
  const env = { JOBS_TEST_STAMP_FILE: file } as NodeJS.ProcessEnv;
  try {
    assert.equal(stampPath(root, env), file);
    const no = (why: RegExp, label: string): void => {
      const r = checkStamp(root, env);
      assert.equal(r.reuse, false, label);
      assert.match(r.reason, why, label);
    };
    no(/no stamp/, 'missing');
    fs.writeFileSync(file, '{ not json');
    no(/corrupt/, 'corrupt');
    fs.writeFileSync(file, '');
    no(/corrupt/, 'empty');
    writeStamp(file, stampFor(root, { ok: false }));
    // writeStamp spreads ok:true first, the caller's ok:false wins: a failed run
    no(/failed run/, 'failed run');
    writeStamp(file, stampFor(root, { extension: { pass: 10, fail: 1, tests: 11 } }));
    no(/failures/, 'recorded failures');
    writeStamp(file, stampFor(root, { headless: { pass: 3, fail: 2, tests: 5 } }));
    no(/failures/, 'recorded headless failures');
    writeStamp(file, stampFor(root, { extension: { pass: 0, fail: 0, tests: 0 } }));
    no(/failures or no passes/, 'no passes at all');
    writeStamp(file, stampFor(root, { hash: 'abc' }));
    no(/no valid hash/, 'bad hash');
    writeStamp(file, stampFor(root, { version: 99 }));
    no(/another version/, 'another version');

    writeStamp(file, stampFor(root));
    const ok = checkStamp(root, env);
    assert.equal(ok.reuse, true);
    assert.match(ok.message, /^reused green npm test from 2026-11-15T10:00:00\.000Z, hash [0-9a-f]{8} \(extension 10 pass \/ 0 fail, headless 3 pass \/ 0 fail, 431s\)$/);

    fs.appendFileSync(path.join(root, 'extension/src/a.ts'), '// edited after the green run\n');
    no(/tree changed/, 'stale after an edit');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the CLI check exits 0 only for a matching green stamp', () => {
  const dir = scratch();
  const file = path.join(dir, 'stamp.json');
  const script = path.join(realRoot, 'scripts', 'test-stamp.mjs');
  const run = () => spawnSync(process.execPath, [script, 'check'], { env: { ...process.env, JOBS_TEST_STAMP_FILE: file }, encoding: 'utf8' });
  try {
    const miss = run();
    assert.equal(miss.status, 1);
    assert.match(miss.stdout, /no reuse: no stamp/);
    writeStamp(file, stampFor(realRoot));
    const hit = run();
    assert.equal(hit.status, 0, hit.stdout + hit.stderr);
    assert.match(hit.stdout, /reused green npm test from .*, hash [0-9a-f]{8}/);
    assert.equal(readStamp(file).stamp.extension.pass, 10);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCounts reads the totals node prints, last summary wins', () => {
  const out = 'ℹ tests 4473\nℹ suites 0\nℹ pass 4472\nℹ fail 1\nℹ duration_ms 1.5\n';
  assert.deepEqual(parseCounts(out), { pass: 4472, fail: 1, tests: 4473 });
  assert.deepEqual(parseCounts('# tests 3\n# pass 3\n# fail 0\n'), { pass: 3, fail: 0, tests: 3 });
  assert.deepEqual(parseCounts('nothing here'), { pass: undefined, fail: undefined, tests: undefined });
});
