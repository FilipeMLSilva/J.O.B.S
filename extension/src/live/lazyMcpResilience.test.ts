// the design notes F4: the connector dies mid-run. A read is restarted once and repeated; a write is never repeated and says so;
// both leave a report.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpConnection } from '../wizard/ports.js';
import type { ResilienceEvent } from '../resilience/report.js';
import { isReadTool, LazyMcpTools } from './lazyMcp.js';

function rig(script: (n: number, method: string) => unknown) {
  let connects = 0;
  let calls = 0;
  const reports: ResilienceEvent[] = [];
  const lazy = new LazyMcpTools(
    async () => {
      connects++;
      const conn: McpConnection = {
        call: async (method: string) => {
          if (method === 'initialize') return {};
          if (method === 'tools/list') return { tools: [{ name: 'confluence_get_page' }, { name: 'confluence_search' }] };
          const v = script(++calls, method);
          if (v instanceof Error) throw v;
          return v;
        },
        close: () => undefined,
      } as McpConnection;
      return conn;
    },
    { sink: { report: (e) => void reports.push(e) }, sleep: async () => undefined, random: () => 0.5 },
  );
  return { lazy, reports, get connects() { return connects; }, get calls() { return calls; } };
}

test('r02 shape: the connector dies during a read: restarted once, the read is repeated, a recovered report is written', async () => {
  const r = rig((n) => (n === 1 ? new Error('mcp server exited (code=1, signal=null)') : { ok: n }));
  const out = (await r.lazy.callTool('confluence_get_page', { page_id: '1' })) as { ok: number };
  assert.equal(out.ok, 2);
  assert.equal(r.connects, 2);
  assert.deepEqual([r.reports[0]!.kind, r.reports[0]!.outcome, r.reports[0]!.via, r.reports[0]!.subject], ['mcp_restart', 'recovered', 'restart', 'confluence_get_page']);
});

test('a read whose connector keeps dying stops after the one restart, with the cause and the next step, and a gave-up report', async () => {
  const r = rig(() => new Error('mcp server exited (code=1, signal=null)'));
  await assert.rejects(r.lazy.callTool('confluence_search', { query: 'x' }), /exited[\s\S]*started the connector again 1 time[\s\S]*Next step: check that Confluence is reachable/);
  assert.equal(r.connects, 2);
  assert.equal(r.reports[0]!.outcome, 'gave-up');
});

test('a write is never repeated: it fails once, says it may have been applied, and is reported', async () => {
  const r = rig(() => new Error('mcp server exited (code=1, signal=null)'));
  await assert.rejects(r.lazy.callTool('confluence_update_page', { page_id: '1' }), /may or may not have been applied/);
  assert.equal(r.calls, 1);
  assert.equal(r.connects, 1);
  assert.equal(r.reports[0]!.kind, 'mcp_restart');
});

test('a tool result with a transient error text is repeated for a read only', async () => {
  const bad = { isError: true, content: [{ type: 'text', text: 'HTTP 502 Bad Gateway' }] };
  const r = rig((n) => (n === 1 ? bad : { ok: true }));
  assert.deepEqual(await r.lazy.callTool('confluence_get_page', {}), { ok: true });
  assert.equal(r.reports[0]!.kind, 'mcp_tool_retry');
  assert.ok(isReadTool('confluence_search') && !isReadTool('confluence_create_page'));
});
