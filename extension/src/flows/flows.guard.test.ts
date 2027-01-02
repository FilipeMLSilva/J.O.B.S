import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { STEPS } from './steps.js';

const MAY_WRITE = new Set(['writes.ts', 'writePorts.ts']);
const WRITE = /jiraWrites|setFlag\(|writeFunnel|GhReviewPoster|\.post\(|\bgh\b.*\b(api|issue)\b|git\s+(push|commit|merge)/;

test('in the flows, only the two files of the writing steps reach a write', () => {
  const code = (f: string) => readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const files = readdirSync(__dirname).filter((f) => f.endsWith('.ts') && !f.includes('.test.'));
  assert.ok(files.length >= 15);
  for (const f of files) assert.equal(WRITE.test(code(f)), MAY_WRITE.has(f), f);
});

test('a text goes up only from the question that approves it: no other step gives an approved one', () => {
  for (const s of STEPS) for (const o of Object.values(s.out)) if (o.kind === 'approved') assert.equal(s.effect, 'ask', s.id);
});
