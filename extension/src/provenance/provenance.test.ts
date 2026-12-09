import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProvenanceMcpCaller, hasProvenanceMarker, isAtlassianWrite, markWrite, provenanceMarker } from './index.js';
import type { McpToolCaller } from '../live/ports.js';

class Spy implements McpToolCaller {
  calls: { name: string; args: Record<string, unknown> }[] = [];
  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ name, args });
    return { ok: true };
  }
}

test('marker text names J.O.B.S and the run, in all four formats', () => {
  for (const f of ['markdown', 'jira', 'html', 'plain'] as const) {
    const m = provenanceMarker('run-42', f);
    assert.ok(m.includes('Written by J.O.B.S — run run-42'), m);
    assert.ok(hasProvenanceMarker(m));
  }
  assert.ok(provenanceMarker('r1', 'html').startsWith('<hr/>'));
  assert.ok(provenanceMarker('r1', 'jira').startsWith('----'));
  assert.equal(provenanceMarker('r1', 'plain'), '--\nWritten by J.O.B.S — run r1');
});

test('markWrite appends once and is idempotent', () => {
  const once = markWrite('Hello', 'r1');
  assert.ok(once.startsWith('Hello\n\n'));
  assert.equal(markWrite(once, 'r1'), once);
  assert.equal(markWrite('', 'r1'), provenanceMarker('r1'));
});

test('an invalid run id is refused, never written unmarked', () => {
  assert.throws(() => provenanceMarker(''), /run id/);
  assert.throws(() => provenanceMarker('bad id!'), /run id/);
  assert.throws(() => markWrite('x', '../etc'), /run id/);
});

test('every Confluence write tool routed through the caller is marked (100%)', async () => {
  const writes: [string, Record<string, unknown>][] = [
    ['confluence_create_page', { space_key: 'S', title: 't', content: 'c' }],
    ['confluence_update_page', { page_id: '1', title: 't', content: 'c2' }],
    ['confluence_add_comment', { page_id: '1', content: 'note' }],
  ];
  const spy = new Spy();
  const caller = new ProvenanceMcpCaller(spy, () => 'run-7');
  for (const [name, args] of writes) {
    await caller.callTool(name, args);
  }
  assert.equal(spy.calls.length, writes.length);
  const marked = spy.calls.filter((c) => Object.values(c.args).some((v) => typeof v === 'string' && hasProvenanceMarker(v)));
  console.log(`provenance: ${marked.length}/${writes.length} writes marked`);
  assert.equal(marked.length, writes.length);
});

test('reads pass through untouched', async () => {
  const spy = new Spy();
  const caller = new ProvenanceMcpCaller(spy, () => undefined);
  await caller.callTool('confluence_get_page', { page_id: '1' });
  await caller.callTool('confluence_search', { query: 'x' });
  assert.deepEqual(spy.calls.map((c) => c.args), [{ page_id: '1' }, { query: 'x' }]);
  assert.equal(isAtlassianWrite('confluence_get_page'), false);
  assert.equal(isAtlassianWrite('confluence_create_page'), true);
  assert.equal(isAtlassianWrite('jira_create_issue'), false, 'Jira is not on the connector any more: its client marks its own writes');
});

test('a write without a run id, or with nowhere to carry a marker, is refused and never sent', async () => {
  const spy = new Spy();
  await assert.rejects(new ProvenanceMcpCaller(spy, () => undefined).callTool('confluence_add_comment', { content: 'x' }), /run id/);
  await assert.rejects(new ProvenanceMcpCaller(spy, () => 'r1').callTool('confluence_delete_page', { page_id: '1' }), /no text field/);
  assert.equal(spy.calls.length, 0);
});
