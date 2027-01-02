import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatActivityOf, questionLine } from './chatActivity.js';
import { PromptGuard } from './promptGuard.js';

const T0 = Date.parse('2026-12-02T13:00:00.000Z');
const ev = (type: string, s: number, data: Record<string, unknown> = {}): string => JSON.stringify({ type, data, id: `${type}-${s}`, timestamp: new Date(T0 + s * 1000).toISOString() });

test('an ask_user still open is a question; the answer (or the call ending) clears it', () => {
  const asking = [
    ev('user.message', 0, { content: 'go' }),
    ev('assistant.turn_start', 1),
    ev('assistant.message', 2, { toolRequests: [{ name: 'ask_user' }] }),
    ev('tool.execution_start', 3, { toolCallId: 'a1', toolName: 'ask_user', arguments: { message: 'Retry the push? Jira said 429.' } }),
    ev('hook.start', 4),
  ];
  assert.deepEqual(chatActivityOf(asking, T0 + 60_000), { kind: 'question', text: 'Retry the push? Jira said 429.', since: T0 + 3000 });
  const answered = [...asking, ev('human_response.recorded', 9, { toolCallId: 'a1' }), ev('tool.execution_complete', 9, { toolCallId: 'a1' })];
  assert.equal(chatActivityOf(answered, T0 + 60_000)?.kind, 'working');
});

test('a turn that ends with a plain answer is idle; one that ended on a tool call is still working', () => {
  const tools = [ev('assistant.turn_start', 0), ev('assistant.message', 1, { toolRequests: [{ name: 'bash' }] }), ev('assistant.turn_end', 2)];
  assert.equal(chatActivityOf(tools, T0)?.kind, 'working');
  const done = [...tools, ev('assistant.turn_start', 3), ev('assistant.message', 4, { content: 'Pushed.', toolRequests: [] }), ev('assistant.turn_end', 5), ev('model.turn_ended', 6)];
  assert.deepEqual(chatActivityOf(done, T0), { kind: 'idle', since: T0 + 5000 });
  assert.equal(chatActivityOf([...done, ev('user.message', 7, { content: 'Push' })], T0)?.kind, 'working');
  assert.equal(chatActivityOf([...tools, ev('session.shutdown', 8)], T0)?.kind, 'idle');
});

test('a tool approval is the person\'s only once the host has not granted it for a while; torn lines are skipped', () => {
  const lines = [ev('assistant.turn_start', 0), ev('permission.requested', 1, { requestId: 'p1', permissionRequest: { toolName: 'jobsSyncPipeline' } }), '{"type":"tool.exec'];
  assert.equal(chatActivityOf(lines, T0 + 2000)?.kind, 'working');
  const late = chatActivityOf(lines, T0 + 20_000);
  assert.equal(late?.kind, 'question');
  assert.match(late?.kind === 'question' ? late.text : '', /jobsSyncPipeline/);
  assert.equal(chatActivityOf([...lines, ev('permission.completed', 2, { requestId: 'p1' })], T0 + 20_000)?.kind, 'working');
  assert.equal(chatActivityOf([], T0), undefined);
});

test('a question\'s row line is its first sentence, capped', () => {
  assert.equal(questionLine('The run stopped at Research.\nWhat should I do?'), 'The run stopped at Research.');
  assert.equal(questionLine('x'.repeat(300), 20).length, 20);
});

test('the same request is not sent into a chat twice while unanswered; a chat waiting on the person is sent nothing more', () => {
  const g = new PromptGuard(15 * 60_000);
  const chat = 'Dev - ABC-1';
  const stop = 'The J.O.B.S dev pipeline of ABC-1 stopped at Research and needs a decision.';
  assert.equal(g.check(chat, stop, T0), undefined);
  g.note(chat, stop, T0);
  assert.match(g.check(chat, `${stop}\n`, T0 + 5_000) ?? '', /not sent again/, 'a second click (whitespace aside) is held');
  assert.match(g.check(chat, stop, T0 + 5_000, { kind: 'working', since: T0 + 1_000 }) ?? '', /not sent again/, 'still being answered');
  assert.equal(g.check(chat, stop, T0 + 60_000, { kind: 'idle', since: T0 + 30_000 }), undefined, 'answered since: a new request');
  assert.equal(g.check(chat, stop, T0 + 16 * 60_000), undefined, 'long ago: sent again');
  assert.equal(g.check('Dev - ABC-2', stop, T0 + 5_000), undefined, 'another chat');
  assert.equal(g.check(chat, 'another job', T0 + 5_000), undefined, 'another request');
  const asking = { kind: 'question' as const, text: 'Retry?', since: T0 };
  assert.match(g.check(chat, 'another job', T0, asking) ?? '', /waiting for your answer/);
  assert.equal(g.check(chat, 'another job', T0, asking, { whileAsking: 'allow' }), undefined, 'a dispatched job may queue behind the question');
  assert.match(g.check(chat, stop, T0 + 5_000, asking, { whileAsking: 'allow' }) ?? '', /not sent again/, 'but never a repeat');
});

test('A turn that ends on a question in plain words is a question', () => {
  const said = (content: string): string[] => [ev('user.message', 0, { content: 'go' }), ev('assistant.turn_start', 1), ev('assistant.message', 2, { content, toolRequests: [] }), ev('assistant.turn_end', 3)];
  const a = chatActivityOf(said('I read the ticket.\n\nShould I keep the old endpoint, or remove it now?'), T0 + 10_000)!;
  assert.equal(a.kind, 'question');
  assert.equal(a.kind === 'question' && a.text, 'Should I keep the old endpoint, or remove it now?');
  assert.equal(chatActivityOf(said('Done: the tests pass.'), T0 + 10_000)!.kind, 'idle', 'a statement is idle');
  assert.equal(chatActivityOf(said('Why did it fail? The lock was held. Fixed it.'), T0 + 10_000)!.kind, 'idle', 'a question in the middle is not the ending');
  assert.equal(chatActivityOf(said('Run this:\n```\nls -la?\n```'), T0 + 10_000)!.kind, 'idle', 'code is not a question');
  const withTools = [...said('Shall I go on?').slice(0, 2), ev('assistant.message', 2, { content: 'Shall I go on?', toolRequests: [{ name: 'x' }] }), ev('assistant.turn_end', 3)];
  assert.equal(chatActivityOf(withTools, T0 + 10_000)!.kind, 'working', 'a turn that called tools goes on');
  const guard = new PromptGuard();
  guard.note('Dev - ABC-1', 'Check the stop', T0);
  assert.ok(guard.check('Dev - ABC-1', 'Check the stop', T0 + 60_000, { kind: 'question', text: 'q', since: T0 + 30_000 }, { whileAsking: 'allow' }) === undefined, 'a turn that ended on a question answered the earlier send');
});

test('A chat the model stopped with a limit is idle for that reason, until the time it named; another error is not that', () => {
  const end = (data: Record<string, unknown>) => chatActivityOf([ev('assistant.turn_start', 1, {}), ev('session.error', 2, data), ev('session.shutdown', 3, {})], T0 + 9_000);
  assert.deepEqual(end({ errorType: 'rate_limit', message: 'Please try again in 2 minutes.' }), { kind: 'idle', since: T0 + 3000, limited: { until: T0 + 122_000 } });
  assert.deepEqual(end({ errorType: 'rate_limit', message: '' }), { kind: 'idle', since: T0 + 3000, limited: {} });
  assert.deepEqual(end({ errorType: 'quota', message: 'You have no credits left' }), { kind: 'idle', since: T0 + 3000 });
});
