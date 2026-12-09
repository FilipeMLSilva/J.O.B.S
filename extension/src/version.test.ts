import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXTENSION_VERSION } from './version.js';
import { initializeMcp } from './wizard/atlassianStep.js';
import { McpConnectionToolCaller } from './live/mcpTools.js';

const pkgVersion = (JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;

test('clientInfo.version is package.json\'s version, from both MCP handshake paths', async () => {
  assert.equal(EXTENSION_VERSION, pkgVersion);
  const seen: unknown[] = [];
  const conn = { call: async (_m: string, p: unknown) => (seen.push(p), {}), notify: () => {}, close: () => {} };
  await initializeMcp(conn as never);
  await new McpConnectionToolCaller(conn as never).callTool('x', {});
  const infos = seen.filter((p) => (p as { clientInfo?: unknown }).clientInfo).map((p) => (p as { clientInfo: unknown }).clientInfo);
  assert.equal(infos.length, 2);
  for (const i of infos) assert.deepEqual(i, { name: 'jobs', version: pkgVersion });
});
