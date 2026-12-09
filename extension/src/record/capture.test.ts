import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RecordCapture } from './capture.js';
import { FakeFileEvents, FakeGitEvents, FakeRecordSink, FakeTerminalEvents } from './fakePorts.js';

function harness(clock: () => number = () => 1000) {
  const sink = new FakeRecordSink();
  const fileEvents = new FakeFileEvents();
  const gitEvents = new FakeGitEvents();
  const terminalEvents = new FakeTerminalEvents();
  const capture = new RecordCapture({ sink, fileEvents, gitEvents, terminalEvents, clock });
  capture.start();
  return { sink, fileEvents, gitEvents, terminalEvents, capture };
}

test('file open and save are captured with the right kind', () => {
  const { fileEvents, sink } = harness();
  fileEvents.opens.fire('/repo/a.ts');
  fileEvents.saves.fire('/repo/a.ts');
  assert.equal(sink.sent.length, 2);
  assert.equal(sink.sent[0].kind, 'file_open');
  assert.equal(sink.sent[1].kind, 'file_save');
  assert.equal(sink.sent[0].summary, '/repo/a.ts');
});

test('a git branch change and a commit are captured', () => {
  const { gitEvents, sink } = harness();
  gitEvents.branchChanges.fire('feature/x');
  gitEvents.commits.fire('abc123');
  assert.equal(sink.sent.length, 2);
  assert.equal(sink.sent[0].kind, 'git_branch');
  assert.equal(sink.sent[0].summary, 'feature/x');
  assert.equal(sink.sent[1].kind, 'git_commit');
});

test('a terminal without shell integration is recorded as not-observable, never dropped silently', () => {
  const { terminalEvents, sink } = harness();
  terminalEvents.starts.fire('term-1', false);
  assert.equal(sink.sent.length, 1);
  assert.equal(sink.sent[0].kind, 'terminal_not_observable');
  assert.equal(sink.sent[0].summary, 'term-1');
});

test('a terminal with shell integration does not get a not-observable event', () => {
  const { terminalEvents, sink } = harness();
  terminalEvents.starts.fire('term-1', true);
  assert.equal(sink.sent.length, 0);
});

test('a planted ghp_-shaped token in a terminal command is never sent to the sink', () => {
  const { terminalEvents, sink } = harness();
  const token = `ghp_${'D'.repeat(36)}`;
  terminalEvents.commands.fire('term-1', `curl -H "Authorization: token ${token}" https://api.github.com`);
  assert.equal(sink.sent.length, 1);
  const event = sink.sent[0];
  assert.equal(event.kind, 'terminal_command');
  assert.ok(!event.summary.includes(token), 'raw token leaked into the record event summary');
  assert.ok(!JSON.stringify(event).includes(token), 'raw token leaked anywhere in the sent payload');
});

test('pause and resume emit explicit session events', () => {
  const { capture, sink } = harness();
  capture.pause();
  capture.resume();
  assert.equal(sink.sent.length, 2);
  assert.equal(sink.sent[0].kind, 'pause');
  assert.equal(sink.sent[0].source, 'session');
  assert.equal(sink.sent[1].kind, 'resume');
});

test('a chat prompt is captured only via the explicit recordChatPrompt call, and is masked too', () => {
  const { capture, sink } = harness();
  const token = `sk-${'E'.repeat(24)}`;
  capture.recordChatPrompt(`use this key ${token} to test`);
  assert.equal(sink.sent.length, 1);
  const event = sink.sent[0];
  assert.equal(event.source, 'chat');
  assert.ok(!event.summary.includes(token));
});

test('the clock is used for every event timestamp', () => {
  const { fileEvents, sink } = harness(() => 42);
  fileEvents.opens.fire('/repo/a.ts');
  assert.equal(sink.sent[0].at, 42);
});

test('dispose stops further events from reaching the sink', () => {
  const { fileEvents, sink, capture } = harness();
  capture.dispose();
  fileEvents.opens.fire('/repo/b.ts');
  assert.equal(sink.sent.length, 0);
});

test('a failed send is logged, never thrown', async () => {
  const fileEvents = new FakeFileEvents();
  const gitEvents = new FakeGitEvents();
  const terminalEvents = new FakeTerminalEvents();
  const logs: string[] = [];
  const failingSink = {
    init: async () => {},
    send: async () => {
      throw new Error('sidecar unreachable');
    },
  };
  const capture = new RecordCapture({
    sink: failingSink,
    fileEvents,
    gitEvents,
    terminalEvents,
    clock: () => 1,
    log: (m) => logs.push(m),
  });
  capture.start();
  assert.doesNotThrow(() => fileEvents.opens.fire('/repo/a.ts'));
  // Let the rejected promise's .catch() run.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(logs.some((l) => l.includes('sidecar unreachable')));
});
