// docs/*'s injectable seams (the design notes C10, "Docs re-indexation").
// Same split as record/ports.ts and decide/ports.ts: engine.ts depends only
// on these interfaces, the real `vscode`-backed implementations live in
// vscodePorts.ts, and fakePorts.ts holds the test doubles. No file in this
// directory except vscodePorts.ts and index.ts imports `vscode`.

export interface Disposable {
  dispose(): void;
}

/** Fires once per markdown file create/change/delete under the workspace.
 * No path or event-kind is carried through on purpose: the Rust side
 * (`jobs_docs::DocIndex::plan`) re-diffs the whole doc source against its
 * own per-file content hashes on every trigger — that's the "content-hash
 * based so only changed files re-index" incremental design — so this
 * engine only ever needs to know "something changed", never which file or
 * how. */
export interface FileWatcherPort {
  onDidChangeMarkdown(cb: () => void): Disposable;
}

/** The docs indexer's narrow request surface — same "just `request`" seam
 * as record/sink.ts's `RecordSidecar` and decide/ports.ts's
 * `DecisionSidecar`, redeclared here rather than imported from either
 * (each module's own copy of this one-method shape, same convention those
 * two already use) since `SidecarManager` already implements exactly this. */
export interface DocsSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface DocsStatusPayload {
  lastIndexed: string | null;
  fileCount: number;
  chunkCount: number;
  staleCount: number;
}

/** What the engine needs from the indexing backend: a full rebuild
 * (`J.O.B.S: Re-index docs`) and an incremental update (the debounced
 * file-watcher trigger). `jobs_docs::DocIndex` — the Rust library this
 * plugs into — does the actual diffing/chunking/BM25 scoring; see that
 * crate's `lib.rs` module doc for the RPC method names this is expected to
 * call once `jobs-core` gains a `docs_rpc.rs` (not built in this
 * milestone). */
export interface DocsIndexer {
  reindexFull(): Promise<DocsStatusPayload>;
  reindexIncremental(): Promise<DocsStatusPayload>;
}

/** An injectable timer, so `DocsReindexEngine`'s debounce is unit-testable
 * without a real clock — `fakePorts.ts`'s `FakeScheduler` fires callbacks
 * on command instead of waiting out real milliseconds, the same reasoning
 * `record/ports.ts`'s `Clock` exists for. */
export interface Scheduler {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
