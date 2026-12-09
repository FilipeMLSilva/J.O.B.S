#!/usr/bin/env node
// Mock MCP server for the lab (the design notes open question 3: "No
// Atlassian sandbox. The lab tests Jira and Confluence against a mock MCP
// server that answers with the same tool shapes from fixtures"). Stands in
// for the pinned `uvx mcp-atlassian` package the wizard actually spawns at
// work, and speaks the REAL MCP stdio transport: one JSON-RPC 2.0 message per
// line (newline-delimited), the `initialize` handshake, then `tools/call`.
// (It used to speak Content-Length frames and made-up methods, which is why
// the lab never saw a real server fail to answer.)
//
// Methods:
//   initialize                        -> protocol version + capabilities
//   tools/call jira_get_all_projects  -> a tool error ("401 Unauthorized") when
//                                        JIRA_PERSONAL_TOKEN=bad-token (M2's planted
//                                        bad-token breakpoint), else fixture.projects
//   tools/call confluence_search      -> a result page (a bad Jira token does not
//                                        affect it)
// Test knobs (environment): MOCK_MCP_STDERR=text is printed to stderr at start;
// MOCK_MCP_DELAY_MS delays every answer (a slow but working server).

import { fixtures } from './fixtures.mjs';

let buffer = '';
const delay = Number(process.env.MOCK_MCP_DELAY_MS || 0);

if (process.env.MOCK_MCP_STDERR) process.stderr.write(`${process.env.MOCK_MCP_STDERR}\n`);

function send(message) {
  const out = () => process.stdout.write(`${JSON.stringify(message)}\n`);
  if (delay > 0) setTimeout(out, delay);
  else out();
}

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });

function handle(message) {
  const { id, method, params } = message;
  if (id === undefined) return; // notifications (notifications/initialized) need no answer

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'mock-mcp-atlassian', version: '0.0.0' } },
    });
    return;
  }

  if (method === 'tools/call' && params?.name === 'jira_get_all_projects') {
    if (process.env.JIRA_PERSONAL_TOKEN === 'bad-token') {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '401 Unauthorized: token rejected' }] } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: text(fixtures.projects) });
    return;
  }

  if (method === 'tools/call' && params?.name === 'confluence_search') {
    send({ jsonrpc: '2.0', id, result: text({ results: fixtures.spaces }) });
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method '${method}'${params?.name ? ` (${params.name})` : ''}` } });
}

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl === -1) return;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // Malformed input is not this fixture's concern.
    }
  }
});

process.stdin.on('end', () => process.exit(0));
