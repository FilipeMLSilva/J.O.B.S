// The docs indexer's outbound seam: calls jobs-docs::DocIndex over the
// sidecar's `docs/*` methods — same "narrow request slice" pattern as
// record/sink.ts's SidecarRecordSink and decide/ports.ts's
// DecisionSidecar.
//
// The methods are served by jobs-core/src/docs_rpc.rs. Every call carries
// `storagePath` (where the index persists) and `workspaceRoot` (the folder
// whose markdown is indexed). With no workspace folder open there is nothing
// to index, so the call rejects; DocsReindexEngine logs and swallows that
// (same "never break editing" rule every other port here follows).

import type { DocsIndexer, DocsSidecar, DocsStatusPayload } from './ports.js';

export class SidecarDocsIndexer implements DocsIndexer {
  constructor(
    private readonly sidecar: DocsSidecar,
    private readonly storagePath: string,
    private readonly getWorkspaceRoot: () => string | undefined,
  ) {}

  private params(): { storagePath: string; workspaceRoot: string } {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      throw new Error('no workspace folder is open — nothing to index');
    }
    return { storagePath: this.storagePath, workspaceRoot };
  }

  async reindexFull(): Promise<DocsStatusPayload> {
    return this.sidecar.request<DocsStatusPayload>('docs/reindexFull', this.params());
  }

  async reindexIncremental(): Promise<DocsStatusPayload> {
    return this.sidecar.request<DocsStatusPayload>('docs/reindexIncremental', this.params());
  }
}
