// M2 breakpoint (the design notes A5 / this milestone's brief): the mock
// MCP server is a real stdio child process, spawned exactly the way the
// pinned `uvx mcp-atlassian` would be in production — via NodeMcpLauncher,
// never a fake — so this test exercises the real wire (newline-delimited
// JSON-RPC, the `initialize` handshake, `tools/call`) end to end, the way
// sidecarIntegration.test.ts exercises the real jobs-core binary.

import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { NodeMcpLauncher } from './mcpClient.js';
import { initializeMcp, proveConfluenceSpaces } from './atlassianStep.js';

const serverPath = path.resolve(__dirname, '..', '..', 'test-fixtures', 'mock-mcp', 'server.mjs');
const node = process.execPath;
const env = { JIRA_URL: 'https://jira.example.com', CONFLUENCE_URL: 'https://confluence.example.com' };

test('mock MCP server: initialize, then the Confluence proof passes with fixture shapes', async () => {
  const launcher = new NodeMcpLauncher(node, [serverPath]);
  const connection = await launcher.launch({ ...env, JIRA_PERSONAL_TOKEN: 'good-token' });
  try {
    await initializeMcp(connection);
    const confluence = await proveConfluenceSpaces(connection);
    assert.equal(confluence.ok, true);
  } finally {
    connection.close();
  }
});

test('mock MCP server: a planted bad Jira token does not touch Confluence (Jira is REST now)', async () => {
  const launcher = new NodeMcpLauncher(node, [serverPath]);
  const connection = await launcher.launch({ ...env, JIRA_PERSONAL_TOKEN: 'bad-token' });
  try {
    await initializeMcp(connection);
    assert.equal((await proveConfluenceSpaces(connection)).ok, true);
  } finally {
    connection.close();
  }
});
