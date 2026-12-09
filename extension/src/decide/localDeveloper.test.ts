import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localDeveloperTicket } from './localDeveloper.js';
import type { PendingItem } from './types.js';

const item = (action: string): PendingItem =>
  ({
    id: 'ABC-123:no-coding-agent',
    ticketId: 'ABC-123',
    kind: 'decision',
    raisedAt: 0,
    payload: { id: 'x', ticket_id: 'ABC-123', question: 'q', context: 'c', options: [{ label: 'Use the local developer agent', confidence: 0.85, recommended: true, action }, { label: 'b', confidence: 0.1, recommended: false }, { label: 'c', confidence: 0.05, recommended: false }] },
  }) as unknown as PendingItem;

test('answering "Use the local developer agent" hands the ticket to the local developer agent', () => {
  assert.equal(localDeveloperTicket(item('use_local_developer'), { kind: 'chosen', option: 1, why: null }), 'ABC-123');
});

test('any other answer or option starts nothing', () => {
  assert.equal(localDeveloperTicket(item('use_local_developer'), { kind: 'chosen', option: 2, why: null }), undefined);
  assert.equal(localDeveloperTicket(item('take_over'), { kind: 'chosen', option: 1, why: null }), undefined);
  assert.equal(localDeveloperTicket(item('use_local_developer'), { kind: 'other', text: 'no', why: null }), undefined);
  assert.equal(localDeveloperTicket(undefined, { kind: 'chosen', option: 1, why: null }), undefined);
});
