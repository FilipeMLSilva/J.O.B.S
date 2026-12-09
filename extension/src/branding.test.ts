//

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXPOSED_COPY, labOnlyPath } from './testLabOnly.js';

const root = join(__dirname, '..', '..');

test('package.json: no command title or description names the earlier tool', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'extension', 'package.json'), 'utf8')) as { description: string; contributes: { commands: { command: string; title: string }[] } };
  assert.doesNotMatch(pkg.description, /the earlier tool/);
  const titled = pkg.contributes.commands.filter((c) => /the earlier tool/i.test(c.title));
  assert.deepEqual(titled.map((c) => c.command), []);
  assert.equal(pkg.contributes.commands.find((c) => c.command === 'jobs.reindexDocs')?.title, 'J.O.B.S: Re-index docs');
});

test('HUMAN-CHECKLIST.md tells the person to run the command by the title it really has', () => {
  // the lab's own checklist when it is there; the shipped source copy leaves it out (SOURCE-NOTES.md), so there the copy the
  // extension bundles (media/docs, kept equal to the lab's by `npm run sync-docs`) is read: the one people actually see.
  const text = readFileSync(EXPOSED_COPY ? join(root, 'extension', 'media', 'docs', 'HUMAN-CHECKLIST.md') : labOnlyPath('humanChecklist'), 'utf8');
  assert.doesNotMatch(text, /the earlier tool: Re-index docs/);
  assert.match(text, /\*\*J\.O\.B\.S: Re-index docs\*\*/);
});
