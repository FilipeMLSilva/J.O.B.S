// Atlassian: flat, nested and partial issue shapes with null fields; a token revoked in the middle of a run (the Confluence connector); a
// cold start right at the timeout boundary (the real stand-in connector, scaled from 13 s to 1.5 s); zero tools versus Confluence tools.
// Jira itself is REST now (src/jira). Every test that launches a connector clears the tracker token variables first (J19, via testEnv).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../../src/jira/fakeJira';
import { FixedRepoResolver } from '../../src/live/fakePorts';
import { readIssue } from '../../src/live/issueShape';
import { LazyMcpTools } from '../../src/live/lazyMcp';
import { JiraTicketSource } from '../../src/live/ticketSource';
import { NodeMcpLauncher } from '../../src/wizard/mcpClient';
import { McpTimeoutError, TimedMcpConnection } from '../../src/wizard/mcpStages';
import { countAtlassianTools, initializeMcp } from '../../src/wizard/atlassianStep';
import { WORKSPACE_ROOT } from './support';
import { exposedSkip, labOnlyPath } from '../../src/testLabOnly';

const envelope = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError ? { isError } : {}) });
const source = (issue: Record<string, unknown> | undefined) => new JiraTicketSource(new FakeJira({ issues: issue ? { 'ABC-1': issue } : {} }), new FixedRepoResolver());

test('readIssue: every partial or null shape reads as empty strings, never throws, never "undefined"', () => {
  const empty = { summary: '', description: '', labels: [], status: '' };
  for (const shape of [undefined, null, 0, 'text', [], {}, { fields: null }, { fields: 'x' }, { fields: [] }, { labels: null, status: null, summary: null, description: null }, { fields: { labels: 'a', status: 7 } }]) {
    assert.deepEqual(readIssue(shape), empty, JSON.stringify(shape));
  }
  assert.deepEqual(readIssue({ summary: 'S' }), { summary: 'S', description: '', labels: [], status: '' });
  assert.deepEqual(readIssue({ fields: { summary: 'S', labels: [null, '', { name: '' }, { name: 'x' }, 'y', 5] } }).labels, ['x', 'y']);
});

test('readIssue: flat wins per field, so a half-flat half-nested answer still reads whole', () => {
  const v = readIssue({ summary: 'flat summary', fields: { description: 'nested description', status: { name: 'Done' }, labels: [{ name: 'a' }] } });
  assert.deepEqual(v, { summary: 'flat summary', description: 'nested description', status: 'Done', labels: ['a'] });
  assert.equal(readIssue({ summary: 'S', labels: [], fields: { labels: ['from-nested'] } }).labels[0], 'from-nested', 'empty flat labels fall back to nested');
});

test('the ticket source: flat, nested and partial answers all give a ticket; a null description is an empty one', async () => {
  const flat = await source({ key: 'ABC-1', summary: 'Flat', description: 'D', labels: ['x'] }).getTicket('ABC-1');
  assert.deepEqual([flat.title, flat.description, flat.labels], ['Flat', 'D', ['x']]);
  const nested = await source({ key: 'ABC-1', fields: { summary: 'Nested', description: null, labels: [] } }).getTicket('ABC-1');
  assert.deepEqual([nested.title, nested.description, nested.labels], ['Nested', '', []]);
  const partial = await source({ summary: 'No key, no labels' }).getTicket('ABC-1');
  assert.deepEqual([partial.title, partial.description, partial.labels], ['No key, no labels', '', []]);
});

test('the ticket source: what cannot be a ticket is an error that says why, not a ticket with holes', async () => {
  await assert.rejects(source({ key: 'ABC-1', summary: '', description: 'D' }).getTicket('ABC-1'), /no summary/);
  await assert.rejects(source({ key: 'ABC-1', summary: null, fields: null }).getTicket('ABC-1'), /no summary/);
  await assert.rejects(source({ key: 'ABC-2', summary: 'Other' }).getTicket('ABC-1'), /answered for ABC-2, not ABC-1/);
  await assert.rejects(source(undefined).getTicket('ABC-1'), /does not exist/);
  for (const bad of ['abc-1', 'ABC-', 'ABC-1; DROP', '', ' ABC-1', 'ABC-1\n', '1-ABC']) {
    await assert.rejects(source({}).getTicket(bad), /not a ticket key/, JSON.stringify(bad));
  }
});

test('an MCP envelope with several text parts is read as one text; a non-text part is ignored (the Confluence connector\'s answers)', async () => {
  const lazy = new LazyMcpTools(
    async () =>
      ({
        call: async (method: string) => (method === 'initialize' ? {} : { content: [{ type: 'image', data: 'xx' }, { type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }] }),
        close: () => undefined,
      }) as never,
    { sleep: async () => undefined, sink: { report: () => undefined } },
  );
  const raw = (await lazy.callTool('confluence_search', { query: 'x' })) as { content: { type: string; text?: string }[] };
  assert.equal(raw.content.filter((p) => p.type === 'text').map((p) => p.text).join(''), '{"a":1}');
});

test('a token revoked in the middle of a run: the second read fails once with the server\'s words, and is not repeated', async () => {
  let calls = 0;
  const lazy = new LazyMcpTools(
    async () =>
      ({
        call: async (method: string) => {
          if (method === 'initialize') return {};
          if (method === 'tools/list') return { tools: [{ name: 'confluence_get_page' }] };
          calls++;
          return calls === 1 ? envelope({ id: '1', title: 'First' }) : envelope('401 Unauthorized: the personal access token has been revoked', true);
        },
        close: () => undefined,
      }) as never,
    { sleep: async () => undefined, sink: { report: () => undefined } },
  );
  assert.deepEqual(JSON.parse(((await lazy.callTool('confluence_get_page', { page_id: '1' })) as { content: { text: string }[] }).content[0]!.text), { id: '1', title: 'First' });
  const second = (await lazy.callTool('confluence_get_page', { page_id: '1' })) as { isError?: boolean; content: { text: string }[] };
  assert.equal(second.isError, true);
  assert.match(second.content[0]!.text, /401 Unauthorized[\s\S]*revoked/);
  assert.equal(calls, 2, 'a 401 is not a transient fault: one try, no repeat that could lock the account');
});

test('zero tools versus Confluence tools: the first is not connected, the second is', async () => {
  const listing = (tools: { name: string }[]) => ({ call: async () => ({ tools }), close: () => undefined }) as never;
  assert.deepEqual(await countAtlassianTools(listing([])), { confluence: 0, confluenceReady: false });
  const only = await countAtlassianTools(listing([{ name: 'confluence_search' }]));
  assert.deepEqual(only, { confluence: 1, confluenceReady: true });
  assert.deepEqual(await countAtlassianTools(listing([{ name: 'jira_get_issue' }])), { confluence: 0, confluenceReady: false }, 'Jira tools do not count: Jira is REST now');
  assert.equal(await countAtlassianTools({ call: async () => ({ tools: 'nope' }), close: () => undefined } as never), undefined);
});

const standIn = labOnlyPath('sandboxJiraDc');
// the stand-in connector lives in the lab's `sandbox`, which the shipped source copy does not include: skipped there, with why.
const NO_STAND_IN = exposedSkip('sandboxJiraDc');
const connect = (env: Record<string, string>) => new NodeMcpLauncher(process.execPath, [standIn]).launch({ JIRA_PERSONAL_TOKEN: 'sbx-token', CONFLUENCE_PERSONAL_TOKEN: 'sbx-token', ...env });

test('a cold start (1.5 s here, 13 s at work) inside the limit succeeds; just over the limit fails with a timeout that names its value', { skip: NO_STAND_IN }, async () => {
  assert.ok(fs.existsSync(standIn));
  const inside = new TimedMcpConnection(await connect({ JIRA_DC_COLD_MS: '1500' }), { downloadMs: 4000, initializeMs: 4000, callMs: 4000, initializeExplicit: true });
  try {
    await initializeMcp(inside);
    assert.equal((await countAtlassianTools(inside))?.confluenceReady, true);
  } finally {
    inside.close();
  }
  const over = new TimedMcpConnection(await connect({ JIRA_DC_COLD_MS: '1500' }), { downloadMs: 900, initializeMs: 900, callMs: 4000, initializeExplicit: true });
  try {
    await assert.rejects(initializeMcp(over), (err: unknown) => {
      assert.ok(err instanceof McpTimeoutError);
      assert.equal((err as McpTimeoutError).stage, 'initialize');
      assert.match((err as Error).message, /within 1 s[\s\S]*jobs\.atlassian\.initializeTimeoutSeconds = 1 s[\s\S]*not a problem with your token/);
      return true;
    });
  } finally {
    over.close();
  }
});

test('the stand-in with zero tools answers the handshake and lists nothing (J17)', { skip: NO_STAND_IN }, async () => {
  const conn = await connect({ JIRA_DC_ZERO_TOOLS: '1' });
  try {
    await initializeMcp(conn);
    assert.equal((await countAtlassianTools(conn))?.confluence, 0);
  } finally {
    conn.close();
  }
});
