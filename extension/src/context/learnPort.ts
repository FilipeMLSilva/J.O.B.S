// Item 5: the compaction decisions go into the E6 usage record (learn/*, the same store the learned preferences are built from;
// no parallel store). Each decision is one event: tool `jobs.compact_<trigger>`, the mode, the repo (hashed by the sidecar), outcome `ok`
// when the person accepted, `declined` (with the `rejected_draft` correction) when they declined, and an `undo` correction when they
// took back a compaction J.O.B.S ran by itself. `learn/tally` reads the newest outcomes of one pattern back, so "stable" is judged on the
// person's own record. Learning paused or off: nothing is recorded and nothing is ever automatic. `vscode`-free.

import type { CompactionTrigger } from './types.js';

export interface LearnRpc {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface Tally {
  /** Newest first. */
  last: ('accepted' | 'declined')[];
  total: number;
}

export interface LearnPort {
  record(trigger: CompactionTrigger, mode: string | undefined, outcome: 'accepted' | 'declined' | 'undone'): Promise<void>;
  tally(trigger: CompactionTrigger, mode: string | undefined): Promise<Tally | undefined>;
}

/** The pattern's tool id: closed shape the usage store accepts (`jobs.` prefix, letters, digits, `_`). */
export const triggerTool = (trigger: CompactionTrigger): string => `jobs.compact_${trigger.replace(/-/g, '_')}`;

export function sidecarLearnPort(sidecar: LearnRpc, opts: { storagePath: string; enabled: () => boolean; repo: () => string | undefined; now: () => number; log?: (m: string) => void }): LearnPort {
  let ready: Promise<void> | undefined;
  const init = (): Promise<void> => {
    ready ??= sidecar.request('learn/init', { storagePath: opts.storagePath }).then(
      () => undefined,
      (err: unknown) => {
        ready = undefined;
        throw err;
      },
    );
    return ready;
  };
  const m = (mode: string | undefined): string => (mode === 'dev' || mode === 'po' ? mode : 'any');
  return {
    async record(trigger, mode, outcome) {
      if (!opts.enabled()) return;
      try {
        await init();
        await sidecar.request('learn/record', {
          tool: triggerTool(trigger),
          mode: m(mode),
          repo: opts.repo(),
          kind: 'command',
          outcome: outcome === 'declined' ? 'declined' : 'ok',
          ...(outcome === 'declined' ? { correction: 'rejected_draft' } : outcome === 'undone' ? { correction: 'undo' } : {}),
          at: opts.now(),
        });
      } catch (err) {
        opts.log?.(`[jobs-context] compaction decision not recorded: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    async tally(trigger, mode) {
      if (!opts.enabled()) return undefined;
      try {
        await init();
        const r = await sidecar.request<{ last?: string[]; total?: number }>('learn/tally', { tool: triggerTool(trigger), mode: m(mode), last: 10 });
        return { last: (r.last ?? []).map((x) => (x === 'accepted' ? 'accepted' : 'declined')), total: r.total ?? 0 };
      } catch (err) {
        opts.log?.(`[jobs-context] compaction pattern not read: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    },
  };
}
