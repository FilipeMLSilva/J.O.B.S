// M1 breakpoint: adopt-existing, diff, no-write-without-approval,
// preserve-content — the four things the design notes's A5 row demands of
// the global instructions writer.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildManagedBlock,
  composeFinalContent,
  diffLines,
  planInstructionsWrite,
  writeInstructions,
  probeInstructionsLocation,
  verifyInstructionsLoaded,
  INSTRUCTIONS_FILENAME,
} from './globalInstructionsStep.js';
import { FakeFsPort, FakeInstructionsConfigPort } from './fakePorts.js';

const seed = { userPreferences: 'Keep it chill.' };
const filePath = '/store/jobs.instructions.md';

test('probeInstructionsLocation: always the profile prompts folder, whatever the setting lists', async () => {
  const config = new FakeInstructionsConfigPort({ '/a/prompts': true, '/b/prompts': false }, '/default/prompts');
  const result = await probeInstructionsLocation(config);
  assert.deepEqual(result, { dir: '/default/prompts', source: 'default', ambiguous: false, skippedRelative: [] });
});

test('probeInstructionsLocation: no setting falls back to the default and flags nothing ambiguous', async () => {
  const config = new FakeInstructionsConfigPort(undefined, '/default/prompts');
  const result = await probeInstructionsLocation(config);
  assert.deepEqual(result, { dir: '/default/prompts', source: 'default', ambiguous: false, skippedRelative: [] });
});

test('plan: no existing file proposes the managed block as the whole file', async () => {
  const fs = new FakeFsPort();
  const plan = await planInstructionsWrite(fs, filePath, seed);
  assert.equal(plan.unchanged, false);
  assert.match(plan.finalContent, /applyTo: "\*\*"/);
  assert.match(plan.finalContent, /Keep it chill\./);
  assert.match(plan.finalContent, /Copilot only\. Ask before posting or writing anywhere\./);
});

test('adopt-existing: an existing JOBS file is read and diffed rather than blindly replaced', async () => {
  const fs = new FakeFsPort();
  const existing = composeFinalContent(undefined, buildManagedBlock({ userPreferences: 'Old preference.' }));
  fs.seed(filePath, existing);

  const plan = await planInstructionsWrite(fs, filePath, seed);
  assert.equal(plan.unchanged, false);
  assert.ok(plan.lines.some((l) => l.startsWith('-') && l.includes('Old preference.')));
  assert.ok(plan.lines.some((l) => l.startsWith('+') && l.includes('Keep it chill.')));
});

test('diff: identical content produces an empty diff and unchanged=true', async () => {
  const fs = new FakeFsPort();
  const content = composeFinalContent(undefined, buildManagedBlock(seed));
  fs.seed(filePath, content);

  const plan = await planInstructionsWrite(fs, filePath, seed);
  assert.equal(plan.unchanged, true);
  assert.deepEqual(plan.lines, []);
});

test('diffLines: reports every removed and added line, nothing else', () => {
  const lines = diffLines('a\nb\nc', 'a\nx\nc');
  assert.deepEqual(lines.sort(), ['+ x', '- b'].sort());
});

test('no-write-without-approval: writeInstructions refuses when approved is false', async () => {
  const fs = new FakeFsPort();
  const plan = await planInstructionsWrite(fs, filePath, seed);

  const result = await writeInstructions(fs, filePath, plan, false);
  assert.equal(result.written, false);
  assert.equal(result.reason, 'not approved');
  assert.equal(await fs.exists(filePath), false);
  assert.equal(fs.writes.length, 0);
});

test('writeInstructions writes only after approval, and the file then matches the plan', async () => {
  const fs = new FakeFsPort();
  const plan = await planInstructionsWrite(fs, filePath, seed);

  const result = await writeInstructions(fs, filePath, plan, true);
  assert.equal(result.written, true);
  assert.equal(await fs.readFile(filePath), plan.finalContent);
});

test('writeInstructions is a no-op when the plan is already unchanged, even with approval', async () => {
  const fs = new FakeFsPort();
  const content = composeFinalContent(undefined, buildManagedBlock(seed));
  fs.seed(filePath, content);
  const plan = await planInstructionsWrite(fs, filePath, seed);

  const result = await writeInstructions(fs, filePath, plan, true);
  assert.equal(result.written, false);
  assert.equal(result.reason, 'already up to date');
});

test('preserve-content: an unrelated pre-existing instructions file keeps its content verbatim above JOBS block', async () => {
  const fs = new FakeFsPort();
  const priorContent = '# My own rules\n\nAlways be kind.\n';
  fs.seed(filePath, priorContent);

  const plan = await planInstructionsWrite(fs, filePath, seed);
  assert.ok(plan.finalContent.startsWith('# My own rules\n\nAlways be kind.'));
  assert.match(plan.finalContent, /jobs:start/);

  await writeInstructions(fs, filePath, plan, true);
  const final = await fs.readFile(filePath);
  assert.match(final, /Always be kind\./);
});

test('preserve-content: re-planning twice never duplicates the prior content', async () => {
  const fs = new FakeFsPort();
  fs.seed(filePath, '# My own rules\n\nAlways be kind.\n');

  const firstPlan = await planInstructionsWrite(fs, filePath, seed);
  await writeInstructions(fs, filePath, firstPlan, true);

  const secondPlan = await planInstructionsWrite(fs, filePath, seed);
  assert.equal(secondPlan.unchanged, true);
  const occurrences = (secondPlan.finalContent.match(/Always be kind\./g) ?? []).length;
  assert.equal(occurrences, 1);
});

test('verifyInstructionsLoaded: fails clearly when the file is missing', async () => {
  const fs = new FakeFsPort();
  const config = new FakeInstructionsConfigPort();
  const result = await verifyInstructionsLoaded(fs, config, filePath, '/dir');
  assert.equal(result.ok, false);
  assert.match(result.detail, /couldn't confirm/);
});

test('verifyInstructionsLoaded: fails clearly when the directory is not an active location', async () => {
  const fs = new FakeFsPort();
  fs.seed(filePath, 'content');
  const config = new FakeInstructionsConfigPort({ '/other': true });
  const result = await verifyInstructionsLoaded(fs, config, filePath, '/dir');
  assert.equal(result.ok, false);
  assert.match(result.detail, /couldn't confirm/);
});

test('verifyInstructionsLoaded: passes when the file exists and the location is active', async () => {
  const fs = new FakeFsPort();
  fs.seed(filePath, 'content');
  const config = new FakeInstructionsConfigPort({ '/dir': true });
  const result = await verifyInstructionsLoaded(fs, config, filePath, '/dir');
  assert.equal(result.ok, true);
});

test('the wizard always names the file jobs.instructions.md', () => {
  assert.equal(INSTRUCTIONS_FILENAME, 'jobs.instructions.md');
});
