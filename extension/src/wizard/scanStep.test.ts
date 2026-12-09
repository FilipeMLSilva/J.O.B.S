import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScan, adoptedCount } from './scanStep.js';
import { FakeCommandRunner, FakeFsPort, fixedCopilotChatDetector } from './fakePorts.js';

const config = { mcpConfigPath: '/store/mcp.json', instructionsPath: '/store/jobs.instructions.md' };

test('scan: everything present is adopted; uv is not looked for (2.4.3: nothing to install for Jira or Confluence)', async () => {
  const runner = new FakeCommandRunner((command) => {
    if (command === 'gh') return { code: 0, stdout: 'gh version 2.62.0\n', stderr: '' };
    return undefined;
  });
  const fs = new FakeFsPort();
  fs.seed(config.mcpConfigPath, JSON.stringify({ servers: { atlassian: { command: 'uvx', args: ['mcp-atlassian'], env: { JIRA_URL: 'https://atc.example.test/jira', CONFLUENCE_URL: 'https://atc.example.test' } } } }));
  fs.seed(config.instructionsPath, 'existing');

  const findings = await runScan({ runner, fs, detectCopilotChat: fixedCopilotChatDetector(true) }, config);

  assert.deepEqual(findings.map((f) => f.id), ['copilot-chat', 'gh', 'mcp-config', 'instructions']);
  assert.ok(findings.every((f) => f.ok));
  assert.ok(!runner.calls.some((c) => /^uvx?$/.test(c.command)), 'uv is never run');
  const { adopted, total } = adoptedCount(findings);
  assert.equal(adopted, 4);
  assert.equal(total, 4);
  // The old connector's addresses are adopted (and the entry is removed later, by a save or Verify).
  const old = findings.find((f) => f.id === 'mcp-config')!;
  assert.deepEqual(old.atlassian, { server: 'atlassian', jiraUrl: 'https://atc.example.test/jira', confluenceUrl: 'https://atc.example.test' });
});

test('scan: nothing present adopts nothing and says what to do', async () => {
  const runner = new FakeCommandRunner(() => undefined);
  const fs = new FakeFsPort();

  const findings = await runScan({ runner, fs, detectCopilotChat: fixedCopilotChatDetector(false) }, config);

  assert.equal(adoptedCount(findings).adopted, 0);
  const gh = findings.find((f) => f.id === 'gh');
  assert.equal(gh?.ok, false);
  assert.match(gh?.detail ?? '', /install/);
});

test('scan: mcp.json with only unrelated servers is not adopted as Atlassian, and nothing is required of it', async () => {
  const runner = new FakeCommandRunner(() => undefined);
  const fs = new FakeFsPort();
  fs.seed(config.mcpConfigPath, JSON.stringify({ servers: { github: { command: 'gh' } } }));

  const findings = await runScan({ runner, fs, detectCopilotChat: fixedCopilotChatDetector(false) }, config);
  const mcp = findings.find((f) => f.id === 'mcp-config');
  assert.equal(mcp?.adopted, false);
  assert.equal(mcp?.ok, true, 'no connector is needed');
  assert.equal(mcp?.atlassian, undefined);
});
