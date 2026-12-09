// An Atlassian MCP server the person already had is adopted into the wizard (settings only, never the token), and
// J.O.B.S keeps its own pinned connector, which the blanket never denies.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runScan } from '../wizard/scanStep.js';
import { FakeCommandRunner, FakeFsPort, fixedCopilotChatDetector } from '../wizard/fakePorts.js';
import { buildMcpServerEntry } from '../wizard/atlassianStep.js';
import { adoptAtlassian, adoptedSummary, isJobsConnector, userMcpServerNames } from './atlassian.js';
import { mcpServerNames } from './blanket.js';

const theirs = {
  servers: {
    'mcp-atlassian': {
      command: 'uvx',
      args: ['mcp-atlassian'],
      env: { JIRA_URL: 'https://jira.acme.example.test', CONFLUENCE_URL: 'https://wiki.acme.example.test', JIRA_PERSONAL_TOKEN: 'SECRET-TOKEN-VALUE', CONFLUENCE_PERSONAL_TOKEN: 'OTHER-SECRET', JIRA_PROJECTS_FILTER: 'ABC, DEF' },
    },
    notes: { command: 'node' },
  },
};

test('the settings are adopted, the tokens are not', () => {
  const a = adoptAtlassian([theirs])!;
  assert.deepEqual(a, { server: 'mcp-atlassian', jiraUrl: 'https://jira.acme.example.test', confluenceUrl: 'https://wiki.acme.example.test', projectKey: 'ABC', deployment: 'datacenter', separateConfluenceToken: true });
  assert.ok(!JSON.stringify(a).includes('SECRET'), 'no token is copied');
  assert.ok(!adoptedSummary(a).includes('SECRET'));
  assert.match(adoptedSummary(a), /its token is not copied, J\.O\.B\.S uses its own pinned connector/);
});

test('Cloud is told from Data Center by the address; a server with no address is not adopted', () => {
  const cloud = adoptAtlassian([{ servers: { atlassian: { command: 'uvx', args: ['x'], env: { JIRA_URL: 'https://acme.atlassian.net', JIRA_PERSONAL_TOKEN: 'a' } } } }])!;
  assert.equal(cloud.deployment, 'cloud');
  assert.equal(cloud.confluenceUrl, undefined);
  assert.equal(cloud.separateConfluenceToken, undefined);
  assert.equal(adoptAtlassian([{ servers: { jira: { command: 'uvx', env: {} } } }]), undefined);
  assert.equal(adoptAtlassian([{ servers: { github: { command: 'gh', env: { JIRA_URL: 'x' } } } }])?.server, 'github', 'any server that carries Jira settings counts; its name is not what decides');
  assert.equal(adoptAtlassian([undefined, 'text', 5]), undefined);
});

test('the CLI shape (mcpServers) is read too, and the first file with settings wins', () => {
  const cli = { mcpServers: { corp: { command: 'x', env: { CONFLUENCE_URL: 'https://wiki.acme.example.test' } } } };
  assert.equal(adoptAtlassian([{ servers: {} }, cli])?.server, 'corp');
});

test('J.O.B.S\'s own connector is recognised by its shape and is never adopted or denied; a look-alike is the person\'s', () => {
  const mine = buildMcpServerEntry({ jiraUrl: 'https://jira.acme.example.test', confluenceUrl: 'https://wiki.acme.example.test' }) as never;
  assert.equal(isJobsConnector('atlassian', mine), true);
  assert.equal(isJobsConnector('atlassian', { ...(mine as object), env: { JIRA_PERSONAL_TOKEN: 'literal' } }), false, 'a literal token is not the wizard\'s entry');
  assert.equal(isJobsConnector('atlassian-2', mine), false);
  assert.equal(isJobsConnector('atlassian', { command: 'uvx', args: ['something-else'], env: { JIRA_PERSONAL_TOKEN: '${input:atlassian-token}' } }), false);
  const both = { servers: { atlassian: mine, 'mcp-atlassian': theirs.servers['mcp-atlassian'], notes: { command: 'n' }, 'jobs-x': {} } };
  assert.deepEqual(userMcpServerNames([both]), ['mcp-atlassian', 'notes']);
  assert.deepEqual(mcpServerNames(both), ['mcp-atlassian', 'notes'], 'the blanket denies the person\'s server and never J.O.B.S\'s');
  assert.equal(adoptAtlassian([{ servers: { atlassian: mine } }]), undefined, 'J.O.B.S\'s own entry is not "theirs"');
});

test('the wizard scan carries the adopted settings and says so', async () => {
  const config = { mcpConfigPath: '/store/mcp.json', instructionsPath: '/store/i.md' };
  const fs = new FakeFsPort();
  fs.seed(config.mcpConfigPath, `// my servers\n${JSON.stringify(theirs)}`);
  const findings = await runScan({ runner: new FakeCommandRunner(() => undefined), fs, detectCopilotChat: fixedCopilotChatDetector(false) }, config);
  const mcp = findings.find((f) => f.id === 'mcp-config')!;
  assert.equal(mcp.atlassian?.jiraUrl, 'https://jira.acme.example.test');
  assert.match(mcp.detail, /settings adopted from your existing "mcp-atlassian" server/);
  assert.ok(!JSON.stringify(findings).includes('SECRET'));
});
