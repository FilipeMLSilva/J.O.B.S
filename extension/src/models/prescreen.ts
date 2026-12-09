// The "was my comment addressed?" pre-screen, on the light model. The deterministic facts (which later commit touched
// the commented file, whether the thread got a reply) come first and are free; the pre-screen reads the comment and the new
// hunk and says addressed, partly or not, with a one-line reason. It is a draft input, never a decision: it posts nothing, and
// when it cannot answer (a refusal, an empty or unreadable answer, the schema failing) the caller goes on exactly as it did
// without it, and the fallback is logged. `vscode`-free.

import { resilience } from '../resilience/report.js';
import { firstJsonObject } from '../viewers/modelAsk.js';
import type { CommentVerdict } from '../viewers/types.js';
import type { RoleAsk } from './ask.js';

export interface PrescreenInput {
  prTitle: string;
  commentsBlock: string;
  changesBlock: string;
  /** The comment ids the blocks hold; an answer for any other id is dropped. */
  ids: readonly number[];
}

export interface PrescreenVerdict {
  verdict: CommentVerdict;
  /** One line. */
  evidence: string;
}

const EVIDENCE_CHARS = 300;

/** The schema check. `undefined` when nothing in the answer is usable. */
export function parsePrescreen(text: string, ids: readonly number[]): Map<number, PrescreenVerdict> | undefined {
  const parsed = firstJsonObject(text) as { items?: unknown } | undefined;
  if (!parsed || !Array.isArray(parsed.items)) return undefined;
  const out = new Map<number, PrescreenVerdict>();
  for (const raw of parsed.items) {
    const it = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const id = Number(it.id);
    const v = typeof it.verdict === 'string' ? it.verdict.toLowerCase().replace(/[\s_-]+/g, '') : '';
    const verdict: CommentVerdict | undefined = v === 'addressed' ? 'addressed' : v === 'partly' || v === 'partlyaddressed' ? 'partly' : v === 'not' || v === 'notaddressed' ? 'not' : undefined;
    const evidence = typeof it.evidence === 'string' ? it.evidence.replace(/\s+/g, ' ').trim() : '';
    if (!verdict || !Number.isInteger(id) || !ids.includes(id) || out.has(id)) continue;
    out.set(id, { verdict, evidence: evidence.slice(0, EVIDENCE_CHARS) });
  }
  return out.size === 0 ? undefined : out;
}

export interface AddressedPrescreen {
  run(input: PrescreenInput): Promise<Map<number, PrescreenVerdict> | undefined>;
}

/** The light pre-screen failed and Re-check goes on without it: a mechanical fallback, so a report (the design notes, F5). */
function skipped(sample: string): void {
  resilience.report({ kind: 'prescreen_skipped', outcome: 'fell-back', attempts: 1, via: 'skip', stage: 'light', sample });
}

export function lightPrescreen(deps: { ask: RoleAsk; log: (message: string) => void }): AddressedPrescreen {
  return {
    async run(input) {
      try {
        const answer = await deps.ask.ask('addressed-check', { PR_TITLE: input.prTitle, COMMENTS_BLOCK: input.commentsBlock, CHANGES_BLOCK: input.changesBlock });
        if (!answer.ok) {
          deps.log(`[jobs-models] addressed pre-screen: the deterministic path is used (${answer.status}: ${answer.message})`);
          skipped(`${answer.status}: ${answer.message}`);
          return undefined;
        }
        const verdicts = parsePrescreen(answer.text, input.ids);
        if (!verdicts) {
          deps.log('[jobs-models] addressed pre-screen: the deterministic path is used (the answer was not the JSON the prompt asks for)');
          skipped('the answer was not the JSON the prompt asks for');
        }
        return verdicts;
      } catch (err) {
        deps.log(`[jobs-models] addressed pre-screen: the deterministic path is used (${err instanceof Error ? err.message : String(err)})`);
        skipped(err instanceof Error ? err.message : String(err));
        return undefined;
      }
    },
  };
}
