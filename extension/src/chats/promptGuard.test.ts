// The same request is never put into a chat twice while it is unanswered, and nothing goes into a chat that waits for the person.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatActivity } from './chatActivity.js';
import { PromptGuard, SAME_PROMPT_MS } from './promptGuard.js';

const at = (kind: ChatActivity['kind'], since: number): ChatActivity => ({ kind, since }) as ChatActivity;

test('a chat that waits for an answer takes nothing, unless the job may queue behind its question', () => {
  const g = new PromptGuard();
  assert.match(g.check('ABC-1', 'go on', 1_000, at('question', 500))!, /waiting for your answer/);
  assert.equal(g.check('ABC-1', 'go on', 1_000, at('question', 500), { whileAsking: 'allow' }), undefined);
  assert.equal(g.check('ABC-1', 'go on', 1_000, at('idle', 500)), undefined);
});

test('the same request is held until the chat answered it; another request or another chat is not', () => {
  const g = new PromptGuard();
  g.note('ABC-1', 'fix the checks', 1_000);
  assert.match(g.check('ABC-1', ' fix  the checks\n', 2_000, at('idle', 900))!, /not answered yet/);
  assert.equal(g.check('ABC-1', 'fix the checks', 2_000, at('idle', 1_500)), undefined, 'it finished a turn since');
  assert.equal(g.check('ABC-1', 'something else', 2_000), undefined);
  assert.equal(g.check('ABC-2', 'fix the checks', 2_000), undefined);
});

test('with the activity unreadable a repeat is held for a while, never for good', () => {
  const g = new PromptGuard();
  g.note('ABC-1', 'fix the checks', 1_000);
  assert.ok(g.check('ABC-1', 'fix the checks', 1_000 + SAME_PROMPT_MS - 1));
  assert.equal(g.check('ABC-1', 'fix the checks', 1_000 + SAME_PROMPT_MS + 1), undefined);
});
