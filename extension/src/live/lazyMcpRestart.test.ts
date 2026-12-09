// A new Jira token or an edited mcp.json restarts the connector, so the next call uses the new one (no window reload).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpConnection } from '../wizard/ports.js';
import { LazyMcpTools } from './lazyMcp.js';

/** A connector whose environment (the token) is read when it starts, as the real child process does. */
function rig(opts: { holdCalls?: boolean; clock?: { t: number } } = {}) {
  const env = { token: 'old-token' };
  const started: string[] = [];
  const closed: string[] = [];
  const release: (() => void)[] = [];
  const lazy = new LazyMcpTools(
    async () => {
      const mine = env.token;
      started.push(mine);
      return {
        call: async (method: string) => {
          if (method === 'initialize') return {};
          if (method === 'tools/list') return { tools: [{ name: 'confluence_get_page' }, { name: 'confluence_update_page' }, { name: 'confluence_search' }] };
          if (opts.holdCalls) await new Promise<void>((r) => release.push(r));
          return { content: [{ type: 'text', text: JSON.stringify({ usedToken: mine }) }] };
        },
        close: () => void closed.push(mine),
      } as McpConnection;
    },
    { sleep: async () => undefined, random: () => 0.5, now: () => opts.clock?.t ?? Date.now() },
  );
  return { lazy, env, started, closed, release };
}

const used = (r: unknown): string => JSON.parse(((r as { content: { text: string }[] }).content[0]!.text)).usedToken as string;

test('a new token: restart() makes the NEXT call run on a connector started with it, and closes the old one', async () => {
  const r = rig();
  assert.equal(used(await r.lazy.callTool('confluence_get_page', {})), 'old-token');
  assert.equal(r.started.length, 1);
  r.env.token = 'new-token';
  assert.equal(r.lazy.restart(), 'restarted');
  assert.equal(r.lazy.connected, false, 'nothing is connected until the next call');
  assert.equal(used(await r.lazy.callTool('confluence_get_page', {})), 'new-token', 'the new value is used on the next call');
  assert.deepEqual(r.started, ['old-token', 'new-token']);
  await new Promise<void>((res) => setImmediate(res));
  assert.deepEqual(r.closed, ['old-token']);
});

test('a call that is running when the token changes finishes on the old connector (a write is never cut off), then the old one is closed', async () => {
  const r = rig({ holdCalls: true });
  const running = r.lazy.callTool('confluence_update_page', { page_id: '1' });
  await new Promise<void>((res) => setTimeout(res, 20));
  assert.equal(r.release.length, 1, 'the write is in flight');
  r.env.token = 'new-token';
  assert.equal(r.lazy.restart(), 'restarted');
  assert.deepEqual(r.closed, [], 'not closed under the running call');
  const next = r.lazy.callTool('confluence_get_page', {});
  await new Promise<void>((res) => setTimeout(res, 20));
  assert.deepEqual(r.started, ['old-token', 'new-token'], 'a new call starts a new connector at once');
  r.release.splice(0).forEach((f) => f());
  assert.equal(used(await running), 'old-token');
  assert.equal(used(await next), 'new-token');
  await new Promise<void>((res) => setImmediate(res));
  assert.deepEqual(r.closed, ['old-token']);
});

test('restart() on a connector that is still starting leaves it alone (it reads the config and the token as it starts); not connected is a no-op', async () => {
  const r = rig();
  assert.equal(r.lazy.restart(), 'not-connected');
  const first = r.lazy.callTool('confluence_get_page', {});
  assert.equal(r.lazy.restart(), 'still-connecting');
  assert.equal(used(await first), 'old-token');
  assert.equal(r.started.length, 1, 'no second start');
});

test('a change older than the connection is already in it: restart(changedAt) skips; a newer change restarts', async () => {
  const clock = { t: 1000 };
  const r = rig({ clock });
  await r.lazy.callTool('confluence_get_page', {});
  assert.equal(r.lazy.restart(900), 'newer-than-change', 'the connector connected after the change');
  assert.equal(r.started.length, 1);
  assert.equal(r.lazy.restart(1500), 'restarted');
});

test('an edited mcp.json: the connect step reads the file again, so the restart picks the edit up', async () => {
  let config = 'https://confluence.one.test';
  const seen: string[] = [];
  const lazy = new LazyMcpTools(async () => {
    seen.push(config);
    return {
      call: async (method: string) => (method === 'tools/list' ? { tools: [{ name: 'confluence_search' }, { name: 'confluence_get_page' }] } : method === 'initialize' ? {} : { content: [{ type: 'text', text: '{}' }] }),
      close: () => undefined,
    } as McpConnection;
  });
  await lazy.callTool('confluence_search', {});
  config = 'https://confluence.two.test';
  await lazy.callTool('confluence_search', {});
  assert.deepEqual(seen, ['https://confluence.one.test'], 'without a restart the old config stays in use for the whole session');
  lazy.restart();
  await lazy.callTool('confluence_search', {});
  assert.deepEqual(seen, ['https://confluence.one.test', 'https://confluence.two.test']);
});
