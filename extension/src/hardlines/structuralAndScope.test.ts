// (1) structural hardlines sit in the registry, each names the test that enforces it, and Warn cannot reach them;
// (2) the two settings that can loosen a rule are application-scoped and read from the user level only: a workspace or folder value is ignored, with a trace line.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { configureHardlines, hardlines, resetHardlines } from './check.js';
import { FLOOR_IDS, RULE_IDS, STRUCTURAL_HARDLINES, STRUCTURAL_IDS } from './registry.js';
import { userLevelValue } from './userLevel.js';
import { assertWired } from '../testWired.js';

const SRC = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { scope?: string }> } } };
const code = (rel: string): string => readFileSync(join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

test('structural hardlines: each has a kind, words, and at least one named test whose file exists and holds a test with that title', () => {
  assert.deepEqual(STRUCTURAL_HARDLINES.map((h) => h.id), [...STRUCTURAL_IDS]);
  assert.ok(STRUCTURAL_HARDLINES.length >= 2);
  for (const h of STRUCTURAL_HARDLINES) {
    assert.equal(h.kind, 'structural');
    assert.ok(h.description.length > 20 && h.tests.length > 0, h.id);
    assert.ok(!(RULE_IDS as readonly string[]).includes(h.id) && !(FLOOR_IDS as readonly string[]).includes(h.id), `${h.id} is not also a rule or floor id`);
    for (const t of h.tests) {
      const file = join(SRC, t.file);
      assert.ok(existsSync(file), `${h.id}: ${t.file} does not exist`);
      const text = readFileSync(file, 'utf8');
      const titles = [...text.matchAll(/^\s*test\((['"`])([\s\S]*?)\1\s*,/gm)].map((m) => m[2]!.replace(/\\'/g, "'"));
      assert.ok(titles.some((x) => x.includes(t.title)), `${h.id}: ${t.file} has no test titled "${t.title}"`);
    }
  }
});

test('structural hardlines never go through check(): Warn cannot reach them, and listing one says so on an amber line', () => {
  const lines: string[] = [];
  configureHardlines({ warn: () => [...STRUCTURAL_IDS], trace: (l) => lines.push(l) });
  try {
    for (const id of STRUCTURAL_IDS) assert.equal(hardlines.check(id), 'refuse', id);
    assert.equal(hardlines.warnedRules().size, 0);
    for (const id of STRUCTURAL_IDS) assert.equal(lines.filter((l) => l.includes(`${id} is structural and is ALWAYS enforced`)).length, 1, id);
  } finally {
    resetHardlines();
  }
});

test('SCOPE: jobs.rules.warn and jobs.aws.allowedWrites are application-scoped, so a repository cannot loosen a rule or allow an AWS write', () => {
  for (const k of ['jobs.rules.warn', 'jobs.aws.allowedWrites']) assert.equal(pkg.contributes.configuration.properties[k]?.scope, 'application', k);
});

test('SCOPE: a workspace or folder value is ignored with one trace line; only the user (global) value counts', () => {
  const lines: string[] = [];
  const trace = (l: string): void => void lines.push(l);
  assert.deepEqual(userLevelValue('jobs.rules.warn', { globalValue: ['prod-always-to-person'], workspaceValue: ['consent-before-jira-write'] }, trace), ['prod-always-to-person']);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /jobs\.rules\.warn is set in a workspace or folder: ignored/);
  assert.equal(userLevelValue('jobs.aws.allowedWrites', { workspaceFolderValue: { 'non-prod': ['x'] } }, trace), undefined, 'a folder value alone gives nothing');
  assert.equal(lines.length, 2);
  assert.equal(userLevelValue('jobs.aws.allowedWrites', { defaultValue: {}, globalValue: { dev: ['y'] } }, trace)?.dev?.[0], 'y');
  assert.equal(lines.length, 2, 'a user-level value traces nothing');
  assert.equal(userLevelValue('jobs.rules.warn', undefined, trace), undefined);
});

test('SCOPE: the code reads both settings through inspect() at the user level, never with a plain get()', () => {
  const setting = code('hardlines/vscodeSetting.ts');
  assert.match(setting, /\.inspect</);
  assert.doesNotMatch(setting, /getConfiguration\([^)]*\)\s*\.get\b/);
  const reg = code('lmtools/register.ts');
  assertWired(reg, ['userLevelSetting', 'jobs.aws', 'allowedWrites']);
  assert.doesNotMatch(reg, /getConfiguration\('jobs\.aws'\)\.get\('allowedWrites'\)/);
  assertWired(setting, ['userLevelSetting', 'jobs.rules', 'warn']);
});
