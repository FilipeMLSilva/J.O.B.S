// The record's outbound seam: sends events to jobs-record over the bridge's
// `record/*` methods (jobs-core/src/record_rpc.rs). `RecordSidecar` is
// deliberately the narrow slice of `SidecarManager` this module needs
// (just `request`), so tests can fake it without spinning up a real
// sidecar — same seam style as modelProvider.ts's `ModelProvider`.

import type { RecordEvent } from './types.js';

export interface RecordSink {
  init(storagePath: string): Promise<void>;
  send(event: RecordEvent): Promise<void>;
}

export interface RecordSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export class SidecarRecordSink implements RecordSink {
  constructor(private readonly sidecar: RecordSidecar) {}

  async init(storagePath: string): Promise<void> {
    await this.sidecar.request('record/init', { storagePath });
  }

  async send(event: RecordEvent): Promise<void> {
    await this.sidecar.request('record/event', event);
  }
}
