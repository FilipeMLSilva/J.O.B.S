// Activation of `jobs.newAgent` (roster/register.ts, through the real `registerRoster`) and `jobs.configureInChat`
// (wizard/configureChatVscode.ts), clicked the way a button or the cockpit nav clicks them, against a stand-in `vscode`; and `readExthostLog` (health/index.ts).

import '../testEnv.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

type Handler = (...a: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const executed: { id: string; args: unknown[] }[] = [];
const inputs: string[] = [];
let inputAnswer: string | undefined;
const fake: Record<string, unknown> = {
  commands: {
    registerCommand: (id: string, h: Handler) => (handlers.set(id, h), { dispose() {} }),
    executeCommand: async (id: string, ...args: unknown[]) => (executed.push({ id, args }), undefined),
    getCommands: async () => [],
  },
  window: { showInputBox: async (o: { title?: string; prompt?: string }) => (inputs.push(o.prompt || o.title || ''), inputAnswer), showQuickPick: async () => undefined, showWarningMessage: async () => undefined, showInformationMessage: async () => undefined },
  workspace: { getConfiguration: () => ({ get: (_k: string, d?: unknown) => d, inspect: () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }) },
  env: { clipboard: { writeText: async () => undefined } },
};
const stub = new Proxy(fake, { get: (t, k) => (k in t ? t[k as string] : class {}) });
const mod = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = mod._load;
mod._load = (request, ...rest) => (request === 'vscode' ? stub : realLoad.call(Module, request, ...rest));

const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(cond(), what);
};
const openQueries = (): string[] => executed.filter((e) => e.id === 'workbench.action.chat.open').map((e) => String((e.args[0] as { query?: string }).query ?? ''));

test('jobs.newAgent: registered by registerRoster; a click asks which repo, then opens the Scaffold Agent chat for it', { timeout: 30_000 }, async () => {
  const { registerRoster } = await import('../roster/register.js');
  const dir = mkdtempSync(join(tmpdir(), 'jobs-activation-'));
  try {
    handlers.clear();
    executed.length = 0;
    const ctx = { subscriptions: [] as unknown[], extension: { id: 'x.jobs' }, globalStorageUri: { fsPath: join(dir, 'g') }, globalState: { get: (_k: string, d: unknown) => d, update: async () => undefined }, extensionUri: { fsPath: dir }, extensionPath: dir };
    const sidecar = { onStateChanged() {}, request: async () => ({}) };
    registerRoster(ctx as never, sidecar as never, async () => undefined);
    assert.ok(handlers.has('jobs.newAgent'), 'jobs.newAgent is registered');
    inputs.length = 0;
    inputAnswer = 'acme/web';
    handlers.get('jobs.newAgent')!();
    await until(() => openQueries().length >= 2, 'the chat was opened');
    assert.deepEqual(inputs, ['J.O.B.S: Which repo is the new agent for?'], 'the repo is asked first (no repos are configured, so a box)');
    assert.equal(executed[0]!.id, 'workbench.action.chat.newChat');
    assert.equal(openQueries()[0], '/rename Scaffold Agent - acme/web');
    assert.equal(openQueries()[1]!.split('\n')[0], 'Scaffold Agent - acme/web');
    assert.equal((executed.filter((e) => e.id === 'workbench.action.chat.open')[1]!.args[0] as { mode?: string }).mode, 'agent');
    // the person closing the box opens nothing
    executed.length = 0;
    inputAnswer = undefined;
    handlers.get('jobs.newAgent')!();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(executed.length, 0, 'no repo, no chat');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('jobs.configureInChat: registered; the Settings button (no arg) and the notice card (a request) both open the Configure J.O.B.S chat, the request in the prompt', { timeout: 30_000 }, async () => {
  const { registerConfigureChat } = await import('../wizard/configureChatVscode.js');
  const { CONFIGURE_CHAT_TITLE } = await import('../wizard/configureChat.js');
  handlers.clear();
  executed.length = 0;
  registerConfigureChat({ subscriptions: [] } as never);
  assert.ok(handlers.has('jobs.configureInChat'), 'jobs.configureInChat is registered');
  await handlers.get('jobs.configureInChat')!();
  assert.equal(executed[0]!.id, 'workbench.action.chat.newChat');
  assert.equal(openQueries()[0], `/rename ${CONFIGURE_CHAT_TITLE}`);
  assert.match(openQueries()[1]!, /configure J\.O\.B\.S by chatting/, 'the Configure prompt');
  assert.equal((executed.filter((e) => e.id === 'workbench.action.chat.open')[1]!.args[0] as { mode?: string }).mode, 'J.O.B.S Dev', 'in the mode agent of the window');
  executed.length = 0;
  await handlers.get('jobs.configureInChat')!({ request: 'Add Detox for acme/mobile-app' });
  assert.match(openQueries()[1]!, /Add Detox for acme\/mobile-app/, 'the request travels in the opener');
});

test('readExthostLog: the text of <dirname(logDir)>/exthost.log; undefined when missing; undefined when unreadable', async () => {
  const { readExthostLog } = await import('../health/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'jobs-exthost-'));
  try {
    const logDir = join(dir, 'window1', 'exthost', 'jobs.jobs');
    mkdirSync(logDir, { recursive: true });
    assert.equal(readExthostLog(logDir), undefined, 'a missing file');
    const file = join(dir, 'window1', 'exthost', 'exthost.log');
    writeFileSync(file, 'line one\nTimed out while searching for workspaceContains\n');
    assert.equal(readExthostLog(logDir), 'line one\nTimed out while searching for workspaceContains\n', 'a found file');
    assert.equal(readExthostLog(join(dir, 'nowhere', 'a')), undefined, 'a folder that does not exist');
    // unreadable: the file is there but opening it fails (EACCES); a directory in its place would read as empty on Windows, so the open itself is made to fail
    const realFs = require('node:fs') as { openSync: unknown };
    const real = realFs.openSync;
    realFs.openSync = () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    };
    try {
      assert.equal(readExthostLog(logDir), undefined, 'unreadable');
    } finally {
      realFs.openSync = real;
    }
    assert.match(readExthostLog(logDir) ?? '', /Timed out while searching/, 'readable again');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
