import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SidecarRecordSink } from './sink.js';

function fakeSidecar() {
  const calls: { method: string; params: unknown }[] = [];
  return {
    calls,
    request: async <T>(method: string, params: unknown): Promise<T> => {
      calls.push({ method, params });
      return { ok: true } as T;
    },
  };
}

test('init calls record/init with the storage path', async () => {
  const sidecar = fakeSidecar();
  const sink = new SidecarRecordSink(sidecar);
  await sink.init('/some/storage/dir');
  assert.equal(sidecar.calls.length, 1);
  assert.equal(sidecar.calls[0].method, 'record/init');
  assert.deepEqual(sidecar.calls[0].params, { storagePath: '/some/storage/dir' });
});

test('send calls record/event with the event as params', async () => {
  const sidecar = fakeSidecar();
  const sink = new SidecarRecordSink(sidecar);
  const event = { source: 'file', kind: 'file_save', summary: '/a.ts', at: 1 } as const;
  await sink.send(event);
  assert.equal(sidecar.calls[0].method, 'record/event');
  assert.deepEqual(sidecar.calls[0].params, event);
});
