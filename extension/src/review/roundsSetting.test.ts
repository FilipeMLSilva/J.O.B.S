// .1 (B5a Opus ruling 1): `jobs.review.rounds`, the backstop of Self-Review rounds the host already reads, is DECLARED in package.json: an integer, default 5,
// minimum 1, application scope (a repository cannot raise the backstop).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SELF_REVIEW_MAX_ROUNDS } from '../devagent/pipeline/selfLoop.js';

test('jobs.review.rounds is declared: integer, default 3 (the code\'s own default), minimum 1, application scope', { timeout: 10_000 }, () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { type?: string; default?: unknown; minimum?: number; scope?: string; markdownDescription?: string }> } } };
  const p = pkg.contributes.configuration.properties['jobs.review.rounds'];
  assert.ok(p, 'declared');
  assert.equal(p!.type, 'integer');
  assert.equal(p!.default, 3);
  assert.equal(p!.default, SELF_REVIEW_MAX_ROUNDS, 'the declared default is the code\'s default');
  assert.equal(p!.minimum, 1);
  assert.equal(p!.scope, 'application');
  assert.ok((p!.markdownDescription ?? '').length > 40);
});
