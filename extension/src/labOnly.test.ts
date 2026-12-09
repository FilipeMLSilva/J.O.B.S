// The skip mechanism. Every skip that exists because a lab-only file is missing from the exposed source copy asks ONE question, through
// ONE helper (testLabOnly.ts): "is SOURCE-NOTES.md at the tree root?". A skip guarded by the file itself (`existsSync(file) ? false : reason`) also skips
// silently in the lab when the file is lost, and a green run then proves nothing about it. This lab-only test fails when such a guard comes back.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

const SRC = __dirname;
const EXT = path.resolve(SRC, '..');

function testFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'out' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) testFiles(p, out);
    else if (e.name.endsWith('.test.ts') && e.name !== 'labOnly.test.ts') out.push(p);
  }
  return out;
}

// A skip decided by a file existing, or worded as "not in this source copy": the exposed-copy skips this batch moved to the helper.
const FILE_GUARDED_SKIP = /existsSync\([^\n]*\)\s*\?\s*false\s*:|not in this source copy|left out (by design|of the shipped)|leaves the lab TODO file out/;

test('S7: no test skips on "the file is missing"; every exposed-copy skip goes through exposedSkip() (the SOURCE-NOTES.md marker)', () => {
  const offenders: string[] = [];
  for (const f of [...testFiles(SRC), ...testFiles(path.join(EXT, 'test'))]) {
    fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach((line, i) => {
      if (line.trim().startsWith('//')) return;
      if (FILE_GUARDED_SKIP.test(line)) offenders.push(`${path.relative(EXT, f)}:${i + 1}: ${line.trim().slice(0, 110)}`);
    });
  }
  assert.deepEqual(offenders, [], 'a skip that tests for the lab-only file itself also fires silently in the lab: use exposedSkip(id) from testLabOnly.ts');
});

import { EXPOSED_COPY, LAB_ONLY, labOnlyPath, TREE_ROOT, type LabOnlyId } from './testLabOnly.js';

test('S7 (lab only): with no SOURCE-NOTES.md marker, no marker-guarded skip would fire: every lab-only file is present', { skip: EXPOSED_COPY && 'the exposed source copy has the marker, so its skips are legitimate' }, () => {
  const missing = (Object.keys(LAB_ONLY) as LabOnlyId[]).filter((id) => !fs.existsSync(labOnlyPath(id))).map((id) => `${id}: ${LAB_ONLY[id].rel}`);
  assert.deepEqual(missing, [], 'a lab-only file is missing from the lab: the tests that read it would be skipped in the exposed copy and must FAIL here');
  assert.equal(fs.existsSync(path.join(TREE_ROOT, 'SOURCE-NOTES.md')), false);
});
