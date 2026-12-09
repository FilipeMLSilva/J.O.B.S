// P2 (2026-10-16): the E2E report shows its evidence on a FAIL. The 05-32-36Z report FAILed F13 and the row said only "FAIL: the setting is
// off and there is no AUTONOMOUS item", with the values the check had captured dropped (and only the first six evidence lines kept, cut
// at 900 characters). A FAIL now prints each failed check with its values and every evidence line the feature recorded.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface Row {
  id: string;
  feature: string;
  steps: string[];
  evidence: string[];
  status: string;
  fails: string[];
  skipReason?: string;
}
interface Check {
  (ok: boolean, what: string, extra?: unknown): boolean;
}
interface Recorder {
  step(s: string): void;
  ev(e: string): void;
  check: Check;
}
interface ReportModule {
  Report: new (outDir: string) => { feature(id: string, name: string, fn: (f: Recorder) => Promise<void>): Promise<Row | undefined>; markdown(meta: Record<string, unknown>): string };
  evidenceCell(row: Row): string;
}

async function load(): Promise<ReportModule> {
  return (await import(pathToFileURL(join(__dirname, '..', '..', 'scripts', 'e2e', 'report.mjs')).href)) as ReportModule;
}

const META = { utc: '2026-10-16T00-00-00Z', vsix: 'x', modelPath: 'fake', placement: 'secondary' };
const rowOf = (md: string, id: string): string => md.split('\n').find((l) => l.startsWith(`| ${id} |`)) ?? '';

async function failingFeature(): Promise<string> {
  const { Report } = await load();
  const report = new Report(join(__dirname, 'unused-e2e-out'));
  const log = console.log;
  console.log = () => undefined;
  try {
    await report.feature('F13', 'Autonomous mode', async (f) => {
      for (let i = 1; i <= 10; i++) f.ev(`seen value ${i}: ${'x'.repeat(40)}`);
      f.check(true, 'the warning is a modal dialog', 'I am accountable / Cancel');
      f.check(false, 'the setting is off and there is no AUTONOMOUS item', `setting true, status bar: ${'S'.repeat(500)} END`);
      f.check(false, 'an object is shown as JSON', { setting: true, bar: 'AUTONOMOUS' });
    });
  } finally {
    console.log = log;
  }
  return rowOf(report.markdown(META), 'F13');
}

test('a FAIL row prints the failed check with the values it captured, not a bare "FAIL: <name>"', async () => {
  const row = await failingFeature();
  assert.match(row, /\| FAIL \|/);
  assert.match(row, /FAIL: the setting is off and there is no AUTONOMOUS item - setting true, status bar: S{500} END/, 'the whole captured value, 500 characters of it');
  assert.match(row, /FAIL: an object is shown as JSON - \{"setting":true,"bar":"AUTONOMOUS"\}/, 'an object is JSON, not [object Object]');
  assert.doesNotMatch(row, /\[object Object\]/);
});

test('a FAIL row keeps EVERY evidence line the feature recorded, not just the first six', async () => {
  const row = await failingFeature();
  for (let i = 1; i <= 10; i++) assert.ok(row.includes(`seen value ${i}:`), `evidence line ${i}`);
  assert.ok(row.includes('ok: the warning is a modal dialog (I am accountable / Cancel)'));
});

test('a PASS row is unchanged: the first six evidence lines, cut at 900 characters', async () => {
  const { Report } = await load();
  const report = new Report(join(__dirname, 'unused-e2e-out'));
  const log = console.log;
  console.log = () => undefined;
  try {
    await report.feature('F01', 'A pass', async (f) => {
      for (let i = 1; i <= 10; i++) f.ev(`seen value ${i}`);
    });
  } finally {
    console.log = log;
  }
  const row = rowOf(report.markdown(META), 'F01');
  assert.ok(row.includes('seen value 6') && !row.includes('seen value 7'));
});

test('a SKIP row says why, and a thrown error is a FAIL that names it', async () => {
  const { evidenceCell } = await load();
  assert.equal(evidenceCell({ id: 'F2', feature: 'x', steps: [], evidence: [], status: 'SKIP', fails: [], skipReason: 'no desktop' }), 'skipped: no desktop');
  const cell = evidenceCell({ id: 'F3', feature: 'x', steps: [], evidence: ['ok: a'], status: 'FAIL', fails: ['threw: boom'] });
  assert.equal(cell, 'FAIL: threw: boom; ok: a');
});
