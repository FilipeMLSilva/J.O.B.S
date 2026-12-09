// 1-int: `jobs_checkAgent` reaches production: registered in LM_TOOLS (so lmtools/register.ts registers it), declared in package.json with its command, called through the
// guarded entry the host uses, and wired in lmtools/register.ts. Reads package.json and the wiring sources as text (outside this folder), so it is in test-always.json.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DISPATCH_ONLY_TOOLS, invokeGuarded, LM_TOOLS, type LmToolDeps } from '../lmtools/core.js';
import { CHECKABLE_SLOTS } from './types.js';
import type { CheckDeps } from './tool.js';

const EXT = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(EXT, 'package.json'), 'utf8')) as {
  contributes: { commands: { command: string; title: string }[]; languageModelTools: { name: string; toolReferenceName: string; modelDescription: string; inputSchema: { required: string[]; properties: Record<string, { enum?: string[] }> } }[] };
};
const tool = LM_TOOLS.find((t) => t.name === 'jobs_checkAgent')!;

const deps = (agentChecks: (() => CheckDeps | undefined) | undefined): LmToolDeps =>
  ({ sidecar: { request: async <T,>() => ({ stopped: false }) as T }, degraded: () => undefined, storagePath: '/s', workspaceRoot: () => undefined, trace: () => undefined, ...(agentChecks ? { agentChecks } : {}) }) as unknown as LmToolDeps;

test('jobs_checkAgent is registered (LM_TOOLS), confirms before its model calls, is callable from the Scaffold chat, and is declared in package.json', () => {
  assert.ok(tool, 'in LM_TOOLS: lmtools/register.ts registers every entry');
  assert.equal(tool.mode, 'any');
  assert.equal(tool.costsModelCall, true);
  assert.ok(tool.confirmation, 'a card before the model calls');
  assert.equal(DISPATCH_ONLY_TOOLS.has('jobs_checkAgent'), false, 'the Scaffold chat (a plain Agent-mode chat) can call it, as it calls jobs_scaffoldAgent');
  const declared = pkg.contributes.languageModelTools.find((t) => t.name === 'jobs_checkAgent')!;
  assert.ok(declared, 'declared in package.json');
  assert.equal(declared.toolReferenceName, 'jobsCheckAgent', 'the name the scaffold prompt uses');
  assert.deepEqual(declared.inputSchema.required, ['agent']);
  assert.deepEqual(declared.inputSchema.properties.slot!.enum, [...CHECKABLE_SLOTS]);
  assert.match(declared.modelDescription, /relay exactly what it says, never a count it did not give/);
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'jobs.refreshAgentCheckBaselines' && c.title === 'J.O.B.S: Refresh agent check baselines'));
});

test('jobs_checkAgent through the guarded entry: it asks for the agent, says plainly when the checks are not available, and reaches checkAgentRun with the deps register.ts builds', async () => {
  assert.match(await invokeGuarded(tool, {}, deps(() => undefined)), /Needs the agent/);
  assert.match(await invokeGuarded(tool, { agent: 'mine' }, deps(() => undefined)), /not available in this window, so nothing was checked\. Say so/);
  assert.match(await invokeGuarded(tool, { agent: 'mine' }, deps(undefined)), /not available in this window/);
  const d = { targets: async () => [] } as unknown as CheckDeps;
  assert.match(await invokeGuarded(tool, { agent: 'mine' }, deps(() => d)), /is not assigned to any step and declares none/);
});

test('lmtools/register.ts wires it once: registerAgentChecks, the deps getter for the tool and the screen, the command disposable (source assertion)', () => {
  const register = readFileSync(join(EXT, 'src', 'lmtools', 'register.ts'), 'utf8');
  assert.equal((register.match(/registerAgentChecks\(\{/g) ?? []).length, 1, 'one registration: it registers the command');
  assert.match(register, /agentChecks: agentChecks\.deps,/);
  assert.match(register, /context\.subscriptions\.push\(agentChecks\.disposable\)/);
  assert.match(register, /setAgentChecksDeps\(agentChecks\.deps, agentChecks\.readDeps\)/, 'the screen also gets the read-only subset (F3 #12)');
  assert.match(register, /onChecked: agentChecksChanged/);
  assert.match(register, /secretScan: async \(text\) => \(await sidecar\.request<\{ found\?: boolean \}>\('review\/scanSecrets'/, 'the secret scan is the sidecar one register.ts already uses');
  assert.match(register, /roster-map\.json/, 'the roster map file the screen and the pipeline read');
  const runner = readFileSync(join(EXT, 'src', 'agentChecks', 'runnerVscode.ts'), 'utf8');
  assert.match(runner, /registerCommand\(REFRESH_BASELINES_COMMAND/);
  assert.match(runner, /REFRESH_BASELINES_COMMAND = 'jobs\.refreshAgentCheckBaselines'/);
});
