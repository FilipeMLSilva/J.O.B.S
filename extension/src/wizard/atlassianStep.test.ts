import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMcpServerEntry,
  checkLeastPrivilege,
  mergeMcpConfig,
  writeMcpConfig,
  connectAtlassianMcp,
  proveConfluenceSpaces,
  MCP_SERVER_NAME,
} from './atlassianStep.js';
import { FakeFsPort, FakeMcpLauncher, FakeSecretInputPort, mcpToolResponder } from './fakePorts.js';

const config = { jiraUrl: 'https://jira.example.com', confluenceUrl: 'https://confluence.example.com' };

test('buildMcpServerEntry: the token is always an input reference, never a literal', () => {
  const entry = buildMcpServerEntry(config);
  assert.equal(entry.command, 'uvx');
  assert.deepEqual(entry.args, ['mcp-atlassian']);
  assert.equal(entry.env.JIRA_PERSONAL_TOKEN, '${input:atlassian-token}');
  assert.equal(entry.env.JIRA_URL, config.jiraUrl);
});

test('checkLeastPrivilege: the proposed entry passes', () => {
  const result = checkLeastPrivilege(buildMcpServerEntry(config));
  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
});

test('checkLeastPrivilege: a literal token value is flagged, never allowed through', () => {
  const entry = buildMcpServerEntry(config);
  entry.env.JIRA_PERSONAL_TOKEN = 'ATATT-literal-secret-value';
  const result = checkLeastPrivilege(entry);
  assert.equal(result.ok, false);
  assert.match(result.issues[0]!, /literal value/);
});

test('checkLeastPrivilege: an env var outside the allow-list is flagged', () => {
  const entry = buildMcpServerEntry(config);
  entry.env.JIRA_API_ADMIN_TOKEN = 'x';
  const result = checkLeastPrivilege(entry);
  assert.equal(result.ok, false);
  assert.match(result.issues[0]!, /not on the least-privilege allow-list/);
});

test('mergeMcpConfig: preserves unrelated existing servers and inputs', () => {
  const existing = JSON.stringify({
    servers: { github: { type: 'stdio', command: 'gh', args: [], env: {} } },
    inputs: [{ id: 'github-token', type: 'promptString', description: 'gh token', password: true }],
  });
  const merged = mergeMcpConfig(existing, buildMcpServerEntry(config));
  assert.ok(merged.servers?.github);
  assert.ok(merged.servers?.[MCP_SERVER_NAME]);
  assert.equal(merged.inputs?.length, 2);
});

test('mergeMcpConfig: re-merging does not duplicate the atlassian-token input', () => {
  const first = mergeMcpConfig(undefined, buildMcpServerEntry(config));
  const second = mergeMcpConfig(JSON.stringify(first), buildMcpServerEntry(config));
  const tokenInputs = second.inputs?.filter((i) => i.id === 'atlassian-token') ?? [];
  assert.equal(tokenInputs.length, 1);
});

test('mergeMcpConfig: malformed existing JSON is treated as empty rather than throwing', () => {
  const merged = mergeMcpConfig('{not json', buildMcpServerEntry(config));
  assert.ok(merged.servers?.[MCP_SERVER_NAME]);
});

test('writeMcpConfig: writes a valid JSON file containing the atlassian entry', async () => {
  const fs = new FakeFsPort();
  const merged = await writeMcpConfig(fs, '/store/mcp.json', config);
  assert.ok(merged.servers?.[MCP_SERVER_NAME]);
  const written = JSON.parse(await fs.readFile('/store/mcp.json'));
  assert.ok(written.servers[MCP_SERVER_NAME]);
});

test('proveConfluenceSpaces: a fake connection answering fixture shapes passes', async () => {
  const launcher = new FakeMcpLauncher(mcpToolResponder());
  const secrets = new FakeSecretInputPort('good-token');
  const connection = await connectAtlassianMcp(launcher, secrets, config);

  const confluence = await proveConfluenceSpaces(connection);

  assert.equal(confluence.ok, true);
  assert.equal(secrets.requests.length, 1);
});

test('proveConfluenceSpaces: an error from the connection is reported, not thrown', async () => {
  const launcher = new FakeMcpLauncher(() => new Error('401 Unauthorized: token rejected'));
  const secrets = new FakeSecretInputPort('bad-token');
  const connection = await connectAtlassianMcp(launcher, secrets, config);

  const confluence = await proveConfluenceSpaces(connection);
  assert.equal(confluence.ok, false);
  assert.equal(confluence.stepId, 'confluence');
  assert.match(confluence.detail, /401/);
});
