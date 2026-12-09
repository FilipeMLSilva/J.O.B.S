// The portfolio printed "0 PASS, 0 FAIL, 0 SKIP across 10 parts (0 features)" and exited 0. A run that executed nothing must fail, loudly.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

interface Row { features: string[] }
interface Verdict {
  zeroFeatureFailure(rows: Row[]): string;
  exitCode(t: { fail: number; broken: number }, rows: Row[]): number;
}
const load = async (): Promise<Verdict> => (await import(pathToFileURL(path.join(__dirname, '..', '..', 'scripts', 'e2e', 'runVerdict.mjs')).href)) as Verdict;

test('0 features across all parts fails with a clear message, even with 0 FAIL and nothing broken', async () => {
  const v = await load();
  const rows = [{ features: [] }, { features: [] }];
  assert.match(v.zeroFeatureFailure(rows), /0 features across 2 part\(s\)/);
  assert.equal(v.exitCode({ fail: 0, broken: 0 }, rows), 1);
  assert.equal(v.exitCode({ fail: 0, broken: 0 }, []), 1);
});

test('a run with features keeps the old rule: green only with no FAIL and no broken part', async () => {
  const v = await load();
  const rows = [{ features: [] }, { features: ['X01'] }];
  assert.equal(v.zeroFeatureFailure(rows), '');
  assert.equal(v.exitCode({ fail: 0, broken: 0 }, rows), 0);
  assert.equal(v.exitCode({ fail: 1, broken: 0 }, rows), 1);
  assert.equal(v.exitCode({ fail: 0, broken: 1 }, rows), 1);
});
