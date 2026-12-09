// F2/F4: the MCP spawn uses the resolved absolute uvx path, a missing uv surfaces before spawning
// with the install command, and a dead child reports one root error (never "JsonRpcConnection is closed").

import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { NodeMcpLauncher } from './mcpClient.js';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { buildMcpServerEntry } from './atlassianStep.js';
import { FakeConfluence } from '../confluence/fakeConfluence.js';
import { installCommand, uvMissingMessage, type ResolveHost } from './toolResolver.js';
import { FakeCommandRunner, FakeCopilotPort, FakeFsPort, FakeInstructionsConfigPort, FakeMcpLauncher, mcpToolResponder, FakeProbePromptPort, FakeSecretInputPort, fixedCopilotChatDetector, fakeJiraFor } from './fakePorts.js';

function fakeHost(files: string[], platform: ResolveHost['platform'] = 'darwin'): ResolveHost {
  return {
    platform,
    env: { PATH: '/usr/bin', SHELL: '/bin/zsh' },
    home: '/Users/f',
    isFile: (f) => files.includes(f),
    capture: async () => undefined,
  };
}

test('the MCP spawn uses the resolved absolute uvx path, with its folder first on the child PATH', async () => {
  const seen: { file: string; args: readonly string[]; path?: string }[] = [];
  // Resolves to /opt/homebrew/bin/uvx (a known location), then really starts node so the launch completes.
  const spawner = ((file: string, args: readonly string[], opts: { env?: Record<string, string> }) => {
    // P3 (2026-10-16): the PATH key is read case-insensitively. PowerShell's is `Path`, Git Bash's is `PATH`, and the copy of
    // `process.env` the launcher builds is a plain object, which is case-sensitive.
    seen.push({ file, args, path: pathOf(opts.env) });
    return spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  }) as unknown as typeof spawn;
  const launcher = new NodeMcpLauncher('uvx', ['mcp-atlassian'], fakeHost(['/opt/homebrew/bin/uvx']), spawner);
  const connection = await launcher.launch({ JIRA_URL: 'https://j' });
  try {
    assert.equal(seen[0]?.file, '/opt/homebrew/bin/uvx');
    assert.deepEqual(seen[0]?.args, ['mcp-atlassian']);
    assert.match(seen[0]?.path ?? '', /^\/opt\/homebrew\/bin:/);
  } finally {
    connection.close();
  }
});

/** The PATH of an env object whatever its key's case (`PATH`, `Path`, `path`). */
function pathOf(env: Record<string, string> | undefined): string | undefined {
  return Object.entries(env ?? {}).find(([k]) => k.toLowerCase() === 'path')?.[1];
}

test('P3: the same spawn when the environment names its PATH `Path` (PowerShell), from any shell', async () => {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() === 'path'));
  const original = pathOf(process.env as Record<string, string>) ?? '/usr/bin';
  for (const k of Object.keys(saved)) delete process.env[k];
  process.env.Path = original;
  const seen: Record<string, string>[] = [];
  const spawner = ((_file: string, _args: readonly string[], opts: { env?: Record<string, string> }) => {
    seen.push({ ...(opts.env ?? {}) });
    return spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  }) as unknown as typeof spawn;
  try {
    const launcher = new NodeMcpLauncher('uvx', ['mcp-atlassian'], fakeHost(['/opt/homebrew/bin/uvx']), spawner);
    const connection = await launcher.launch({ JIRA_URL: 'https://j' });
    connection.close();
    const pathKeys = Object.keys(seen[0] ?? {}).filter((k) => k.toLowerCase() === 'path');
    assert.equal(pathKeys.length, 1, `one PATH key in the child env, not two (${pathKeys.join(', ')})`);
    assert.equal(pathOf(seen[0]), `/opt/homebrew/bin:${original}`, "the tool's folder first, then the whole original PATH");
  } finally {
    for (const k of Object.keys(process.env)) if (k.toLowerCase() === 'path') delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('a missing uv is reported before anything is spawned, with the install command', async () => {
  let spawned = 0;
  const spawner = (() => (spawned++, undefined)) as unknown as typeof spawn;
  for (const platform of ['darwin', 'win32'] as const) {
    const launcher = new NodeMcpLauncher('uvx', ['mcp-atlassian'], fakeHost([], platform), spawner);
    await assert.rejects(() => launcher.launch({}), (err: Error) => {
      assert.equal(err.message, uvMissingMessage(platform));
      assert.match(err.message, new RegExp(`install it: ${installCommand('uv', platform).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      return true;
    });
  }
  assert.equal(spawned, 0);
});

test('a spawn failure of another command is one plain error from launch', async () => {
  const launcher = new NodeMcpLauncher('jobs-no-such-command-xyz', []);
  await assert.rejects(() => launcher.launch({}), /could not start jobs-no-such-command-xyz/);
});

test('a child that dies reports the root error on every later call, not "JsonRpcConnection is closed"', async () => {
  const launcher = new NodeMcpLauncher(process.execPath, ['-e', 'console.error("uvx: failed to resolve mcp-atlassian"); process.exit(3)']);
  const connection = await launcher.launch({});
  await new Promise((r) => setTimeout(r, 400)); // let it die
  for (const method of ['jira/list_projects', 'confluence/list_spaces']) {
    await assert.rejects(() => connection.call(method), (err: Error) => {
      assert.match(err.message, /mcp server exited \(code=3/);
      assert.match(err.message, /failed to resolve mcp-atlassian/);
      assert.doesNotMatch(err.message, /JsonRpcConnection is closed/);
      return true;
    });
  }
  connection.close();
});

// ---- the engine: no uv needed at all ----

const paths: WizardPaths = { mcpConfigPath: '/store/mcp.json', scanInstructionsHintPath: '/store/i.md', modeSettingsPath: '/store/mode.json', memorySettingsPath: '/store/memory.json' };

test('engine: without uv or uvx on the machine, Jira and Confluence are proved by J.O.B.S own clients; nothing is launched or written', async () => {
  const fs = new FakeFsPort();
  const launcher = new FakeMcpLauncher(mcpToolResponder());
  const ports: WizardPorts = {
    runner: new FakeCommandRunner().withTools({}),
    fs,
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig: new FakeInstructionsConfigPort(),
    mcpLauncher: launcher,
    jira: fakeJiraFor(),
    confluence: (url) => new FakeConfluence({ url }),
    secrets: new FakeSecretInputPort('tok'),
  };
  const engine = new WizardEngine(ports, paths);
  const jira = await engine.proveJira('https://acme.atlassian.net');
  const confluence = await engine.proveConfluence({ url: 'https://acme.atlassian.net/wiki', tokenId: 'atlassian-token' });
  assert.equal(jira.ok, true, jira.detail);
  assert.equal(confluence.proof.ok, true, confluence.proof.detail);
  assert.equal(launcher.launches.length, 0, 'no connector is started');
  assert.deepEqual(fs.writes, [], 'no mcp.json is written');
  // The retired connector's entry builder is library code only now.
  assert.equal(buildMcpServerEntry({ jiraUrl: 'https://jira.example.test', confluenceUrl: 'https://confluence.example.test' }).command, 'uvx');
});
