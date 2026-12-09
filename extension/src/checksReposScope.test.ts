import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// The per-repository commands J.O.B.S runs are a machine-level setting. A workspace's .vscode/settings.json (a cloned repository's own file)
// must not be able to set which commands run, so the setting is `application` scoped, like the other settings that decide what runs.
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { scope?: string }> } } };

test('F2b N6: jobs.checks.repos is application scoped', { timeout: 10_000 }, () => {
  const entry = pkg.contributes.configuration.properties['jobs.checks.repos'];
  assert.ok(entry, 'the setting is contributed');
  assert.equal(entry.scope, 'application');
});
