import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SidecarDocsIndexer } from './sink.js';
import type { DocsStatusPayload } from './ports.js';

const STATUS: DocsStatusPayload = { lastIndexed: '2026-09-30T00:00:00Z', fileCount: 2, chunkCount: 5, staleCount: 0 };

function fakeSidecar() {
  const calls: { method: string; params: unknown }[] = [];
  return {
    calls,
    async request<T>(method: string, params: unknown): Promise<T> {
      calls.push({ method, params });
      return STATUS as T;
    },
  };
}

test('reindexFull calls docs/reindexFull with storagePath and workspaceRoot and returns the status', async () => {
  const sidecar = fakeSidecar();
  const indexer = new SidecarDocsIndexer(sidecar, '/store', () => '/ws');
  assert.deepEqual(await indexer.reindexFull(), STATUS);
  assert.deepEqual(sidecar.calls, [
    { method: 'docs/reindexFull', params: { storagePath: '/store', workspaceRoot: '/ws' } },
  ]);
});

test('reindexIncremental calls docs/reindexIncremental', async () => {
  const sidecar = fakeSidecar();
  const indexer = new SidecarDocsIndexer(sidecar, '/store', () => '/ws');
  await indexer.reindexIncremental();
  assert.equal(sidecar.calls[0]?.method, 'docs/reindexIncremental');
});

test('with no workspace folder open the call rejects without touching the sidecar', async () => {
  const sidecar = fakeSidecar();
  const indexer = new SidecarDocsIndexer(sidecar, '/store', () => undefined);
  await assert.rejects(indexer.reindexFull(), /no workspace folder/);
  assert.equal(sidecar.calls.length, 0);
});
