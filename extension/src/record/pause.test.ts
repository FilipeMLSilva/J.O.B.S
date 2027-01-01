import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RecordCapture } from './capture.js';
import { RecordPauseController } from './pauseController.js';
import { pauseMark } from './pauseMark.js';

function windowOn(dir: string) {
  const sent: string[] = [];
  const said: string[] = [];
  const on: Record<string, (...a: never[]) => void> = {};
  const listen = (name: string) => (cb: (...a: never[]) => void) => ((on[name] = cb), { dispose: () => undefined });
  const capture = new RecordCapture({
    sink: { send: async (e: { kind: string }) => void sent.push(e.kind) },
    fileEvents: { onDidOpenTextDocument: listen('open'), onDidSaveTextDocument: listen('save') },
    gitEvents: { onDidChangeBranch: listen('branch'), onDidCommit: listen('commit') },
    terminalEvents: { onDidStartTerminal: listen('terminal'), onDidRunCommand: listen('command') },
    held: pauseMark(dir),
  } as unknown as ConstructorParameters<typeof RecordCapture>[0]);
  capture.start();
  const work = (): void => {
    for (const [name, args] of [['open', ['a.ts']], ['save', ['a.ts']], ['branch', ['main']], ['commit', ['abc']], ['command', ['t', 'npm test']]] as const) on[name]!(...(args as unknown as never[]));
    capture.recordChatPrompt('hello');
  };
  return { sent, said, capture, work, pause: new RecordPauseController(capture, { info: (m) => void said.push(m) }) };
}

test('paused means nothing is recorded: in this window, in another, and after a restart; twice says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-pause-'));
  const a = windowOn(dir);
  const b = windowOn(dir);
  a.work();
  assert.equal(a.sent.length, 6);
  a.sent.length = 0;
  a.pause.pause();
  a.work();
  b.work();
  assert.deepEqual([a.sent, b.sent], [['pause'], []]);
  a.pause.pause();
  assert.match(a.said.at(-1)!, /already paused/);
  const later = windowOn(dir);
  later.work();
  assert.deepEqual(later.sent, [], 'VS Code was restarted: still paused');
  later.pause.resume();
  later.work();
  assert.deepEqual([later.sent[0], later.sent.length], ['resume', 7]);
  later.pause.resume();
  assert.match(later.said.at(-1)!, /not paused/);
  a.sent.length = 0;
  a.work();
  assert.equal(a.sent.length, 6, 'the window that paused it records again too');
});

test('a pause that cannot be kept in storage still holds in its own window', () => {
  const sent: string[] = [];
  const capture = new RecordCapture({ sink: { send: async (e: { kind: string }) => void sent.push(e.kind) }, held: { get: () => false, set: () => false } } as unknown as ConstructorParameters<typeof RecordCapture>[0]);
  capture.pause();
  capture.recordChatPrompt('hello');
  assert.deepEqual(sent, ['pause']);
  capture.resume();
  capture.recordChatPrompt('hello');
  assert.deepEqual(sent, ['pause', 'resume', 'chat_prompt']);
});
