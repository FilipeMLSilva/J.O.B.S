// Three one-line wirings in `vscode`-bound files that were dead until the line was added (the handovers say so) and that no test noticed.
//   1. `registerPoActions` arms the lazy Jira writer: DRIVEN through the real function against a stand-in `vscode`; it is armed before the long PO setup, so the
//      call may fail later on the stand-in and the writer must be there all the same. Without the `poWriterHolder.arm(` line `poJiraWriter()` is undefined.
//   2. The chat push and the review engine get the cockpit's Criteria source (`criteria: criteriaForReview`, lmtools/register.ts).
//   3. The PR review session picks its model from the review slot through `chooseSessionModel` (viewers/panel.ts).
// 2 and 3 live inside functions that need a whole window (the sidecar, the cockpit, the model list), so they are pinned as source text, with the line itself.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

const fake: Record<string, unknown> = {
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
  window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
  workspace: { getConfiguration: () => ({ get: (_k: string, d?: unknown) => d, inspect: () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }) },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
};
const stub = new Proxy(fake, { get: (t, k) => (k in t ? t[k as string] : class {}) });
const mod = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = mod._load;
mod._load = (request, ...rest) => (request === 'vscode' ? stub : realLoad.call(Module, request, ...rest));

const memento = () => {
  const m = new Map<string, unknown>();
  return { get: (k: string, d?: unknown) => (m.has(k) ? m.get(k) : d), update: async (k: string, v: unknown) => void m.set(k, v), keys: () => [...m.keys()] };
};

test('registerPoActions arms the lazy Jira writer at activation: poJiraWriter() answers before any cockpit or PO surface opened', { timeout: 30_000 }, async () => {
  const { poJiraWriter, registerPoActions } = await import('./register.js');
  const { JiraPoWriter } = await import('./jiraWriter.js');
  assert.equal(poJiraWriter(), undefined, 'not armed before activation');
  const ctx = { subscriptions: [] as unknown[], globalStorageUri: { fsPath: join(__dirname, '..', '..', '..', '.test-armwriter') }, workspaceState: memento(), globalState: memento(), extension: { id: 'x.jobs', packageJSON: {} }, secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined, onDidChange: () => ({ dispose() {} }) } };
  const sidecar = { request: async () => ({ stopped: false, mode: 'dev' }), onStateChanged() {} };
  try {
    registerPoActions(ctx as never, sidecar as never, () => undefined);
  } catch (err) {
    // the stand-in `vscode` is thin: a later part of the long PO setup may fail; the writer is armed before that
    console.log(`[armWriter.test] registerPoActions stopped later on the stand-in: ${err instanceof Error ? err.message : String(err)}`);
  }
  const writer = poJiraWriter();
  assert.ok(writer instanceof JiraPoWriter, 'the writer is built on first use');
  assert.equal(poJiraWriter(), writer, 'every caller gets the same instance');
});

const src = (rel: string): string => readFileSync(join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');

test('lmtools/register.ts hands the cockpit Criteria source to the chat push (Self mode) and to the review engine', () => {
  const lm = src('lmtools/register.ts');
  assert.match(lm, /const chatPush = createChatPushTool\(\{\n\s*criteria: criteriaForReview,/, 'the chat push is given `criteria: criteriaForReview`');
  assert.match(lm, /new ReviewEngine\(\{\n\s*sidecar,\n\s*degraded: getDegraded,\n\s*criteria: criteriaForReview,/, 'the review engine is given the same source');
  assert.ok(lm.includes("import { criteriaForReview } from '../acceptance/acceptanceVscode.js';"), 'and it is the acceptance service source (the cockpit Criteria tab)');
});

test('viewers/panel.ts builds the PR review session on the model chosen from the review slot (resolveSlots(...).review -> chooseSessionModel), and says the fallback', () => {
  const v = src('viewers/panel.ts');
  assert.match(v, /resolveSlots\(\{ repo: repoKey, all: parseAllPicks\([^\n]*\), map, agents: undefined \}\)\.review;/);
  assert.match(v, /const choice = chooseSessionModel\(\{ wanted: slot\.modelFrom !== 'default' \? slot\.model : undefined, models: concrete\.map\(asCandidate\), current: own \? asCandidate\(own\) : undefined \}\);/);
  assert.match(v, /for \(const line of choice\.lines\) trace\(`\[jobs-review\] \$\{line\}`\);/, 'the fallback is traced');
  assert.match(v, /const chosenModel = choice\.id \? /);
  assert.match(v, /lmSessionModel\(picked\.model,/, 'the session sends on the chosen model');
});
