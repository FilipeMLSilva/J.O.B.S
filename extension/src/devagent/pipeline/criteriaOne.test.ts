// ONE criteria assembly. `acceptanceFor` (devagent/pipeline/session.ts) is the module-level function the pipeline's checker and the in-depth review
// both call, so the list a change is judged against is built in one place. The `jobs_reviewDraft` draft path still asks the Rust sidecar to assemble its own
// (review_rpc.rs `acceptance_criteria(description)`): moving it needs a protocol change, so that test is SKIPPED with the reason (Needs Opus, jobs-2.5.0-B1.md).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptanceFor } from './session.js';
import { sessionSource } from '../../testFixtures/sessionSource.js';

const SRC = join(__dirname, '..', '..');
const code = (rel: string): string => readFileSync(join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const WITH_CRITERIA = { title: 'Rate limit', description: '## Acceptance Criteria\n\n- Requests over 100/min return 429\n- The limit is configurable\n' };
const NONE = { title: 'Rate limit', description: 'Please add a rate limiter.' };

test('acceptanceFor: the service list first; else the ticket text; else one title criterion, unless the caller asks for none', async () => {
  assert.deepEqual(await acceptanceFor({ criteria: async () => ({ lines: ['ACC-1: from the service'] }) }, 'AB-1', WITH_CRITERIA), ['ACC-1: from the service']);
  assert.deepEqual(await acceptanceFor({}, 'AB-1', WITH_CRITERIA), ['ACC-1: Requests over 100/min return 429', 'ACC-2: The limit is configurable']);
  const failing = { criteria: async () => Promise.reject(new Error('down')), trace: (l: string) => traced.push(l) };
  const traced: string[] = [];
  assert.deepEqual(await acceptanceFor(failing, 'AB-1', WITH_CRITERIA), ['ACC-1: Requests over 100/min return 429', 'ACC-2: The limit is configurable']);
  assert.match(traced.join('\n'), /criteria service failed/);
  assert.deepEqual(await acceptanceFor({}, 'AB-1', NONE), ["ACC-1: Rate limit (the ticket's own request)"]);
  assert.deepEqual(await acceptanceFor({}, 'AB-1', NONE, { titleFallback: false }), [], 'the in-depth review invents no criterion');
});

test('the pipeline and the in-depth review reach the same acceptanceFor', () => {
  const session = sessionSource();
  assert.match(session, /export async function acceptanceFor\(/, 'the one function is exported at module level');
  assert.match(session, /return acceptanceFor\(\{ criteria: this\.deps\.criteria/, 'the pipeline session delegates to it');
  const panel = code('viewers/panel.ts');
  assert.match(panel, /import \{ acceptanceFor \} from '\.\.\/devagent\/pipeline\/session\.js'/, 'the in-depth review imports it');
  assert.match(panel, /await acceptanceFor\(/, 'and calls it');
  assert.doesNotMatch(panel, /extractDeterministic/, 'the review no longer assembles criteria on its own');
});

test('the jobs_reviewDraft draft path reaches the same acceptanceFor', () => {
  assert.match(code('review/engine.ts'), /acceptanceFor\(/);
});
