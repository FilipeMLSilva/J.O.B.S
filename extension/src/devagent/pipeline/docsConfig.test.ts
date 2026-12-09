// The full documentation's settings and its one gate (docsConfig.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARM_MS, checkDocsPatch, DocsConfigStore, FullDocsArming, globRe, inDocsScope } from './docsConfig.js';

test('Scope globs: ** any depth, * one segment, a bare name anywhere; exclude wins over include', () => {
  assert.ok(globRe('src/**').test('src/a/b.ts'));
  assert.ok(globRe('src/**/*.ts').test('src/a.ts'));
  assert.ok(!globRe('src/*.ts').test('src/a/b.ts'));
  assert.ok(globRe('*.generated.ts').test('lib/x.generated.ts'));
  const cfg = { include: ['src/**'], exclude: ['src/gen/**', '*.d.ts'] };
  assert.equal(inDocsScope('src/app.ts', cfg), true);
  assert.equal(inDocsScope('src/gen/api.ts', cfg), false);
  assert.equal(inDocsScope('src/types.d.ts', cfg), false);
  assert.equal(inDocsScope('scripts/x.ts', cfg), false);
  assert.equal(inDocsScope('anything.ts', undefined), true);
});

test('A setting from the chat is checked before it is saved', () => {
  assert.deepEqual(checkDocsPatch({ include: [' src/** '], maxFilesPerRun: 10 }), { ok: true, value: { include: ['src/**'], maxFilesPerRun: 10 } });
  assert.equal(checkDocsPatch({ include: 'src/**' }).ok, false);
  assert.equal(checkDocsPatch({ maxFilesPerRun: 0 }).ok, false);
  assert.equal(checkDocsPatch({ maxFilesPerRun: 2.5 }).ok, false);
});

test('The full documentation runs only once armed by the button: one press, one run, within the day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-arm-'));
  try {
    const arm = new FullDocsArming(dir);
    assert.equal(await arm.armed('acme/api'), false, 'never pressed');
    await arm.arm('Acme/API', 1_000);
    assert.equal(await arm.armed('acme/api', 2_000), true);
    assert.equal(await arm.armed('acme/api', 1_000 + ARM_MS), false, 'a press from yesterday does not start a run today');
    await arm.consume('acme/api');
    assert.equal(await arm.armed('acme/api', 2_000), false, 'the run took it');
    const store = new DocsConfigStore(dir);
    await store.set('acme/api', { include: ['src/**'], maxFilesPerRun: 5 });
    await store.set('acme/api', { exclude: ['src/gen/**'], clear: ['maxFilesPerRun'] });
    const got = await store.get('ACME/api');
    assert.deepEqual({ include: got?.include, exclude: got?.exclude, max: got?.maxFilesPerRun }, { include: ['src/**'], exclude: ['src/gen/**'], max: undefined });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
