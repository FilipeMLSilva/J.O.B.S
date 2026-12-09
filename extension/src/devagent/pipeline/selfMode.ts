// B5a M2: Self mode of the ONE review engine, on the runner. Self-Review is `runner.call` in the Review slot: the instructions are the Review agent
// file's "Self mode" section, the data is the M1 input (review/input.ts, the same builder the PR engine uses). One request, no tool loop. When the answer shows
// the model lacked context, J.O.B.S rebuilds the input WIDENED (one more call-graph level, sibling modules, more of each file) and asks ONCE more, never twice.
// `vscode`-free.

import type { ActionContract, SchemaResult } from '../../contract/types.js';
import { renderReviewInput, type ReviewInput } from '../../review/input.js';
import { codeOf, runCall } from '../../runner/call.js';
import type { ActionRecorder } from '../../runner/record.js';
import { createSelfReviewer, parseSelfReview, type SelfReviewAsk, type SelfReviewInput, type SelfReviewPort, type SelfReviewResult } from './selfReview.js';

/** The agent file's "Self mode" section (extension/agents/jobs-review.agent.md): the instructions of the Self-Review call. Undefined when it is not there. */
export function selfModeInstructions(agentFile: string): string | undefined {
  const lines = agentFile.replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex((l) => /^## Self mode/.test(l));
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  const text = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return text || undefined;
}

type Validation = NonNullable<ReturnType<typeof parseSelfReview>>;
const parseValidation = (text: string): SchemaResult<Validation> => {
  const v = parseSelfReview(text);
  return v ? { ok: true, value: v } : { ok: false, error: 'the answer is not the review JSON' };
};

export interface SelfReviewCallInput {
  built: ReviewInput;
  answered?: string;
}

const FENCE = '```';
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n)}\n... (cut)`);

/** The ONE builder's rendering, then the developer's answer when there is one (the instructions come from the agent file). */
export function selfReviewBody(i: SelfReviewCallInput): string {
  return [
    renderReviewInput(i.built),
    ...(i.answered ? ["The developer's answer to your previous findings:", `${FENCE}answer`, clip(i.answered.split(FENCE).join("'''"), 3000), FENCE] : [])].join('\n');
}

/** Self mode as an action contract in the Review slot: ONE request, no tools, the review JSON. */
export const SELF_REVIEW_CONTRACT: ActionContract<SelfReviewCallInput, Validation> = {
  id: 'review',
  version: 1,
  kind: 'call',
  inputs: selfReviewBody,
  capabilities: [],
  output: { parse: parseValidation },
  verify: () => [],
  gates: [],
  writes: [],
  limits: { maxTurns: 1, maxToolCalls: 0, maxTokens: 120_000, wallMs: 300_000 },
  recommendedModel: 'plan',
};

/** The file paths a "missing context" line names ("src/app/page.tsx (the file the plan requires changing)"). */
export function namedPaths(missing: readonly string[]): string[] {
  const out = new Set<string>();
  for (const m of missing) for (const hit of m.matchAll(/(?:^|[\s(`'"])((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z][\w]{0,5})(?=$|[\s),:;`'"])/g)) if (hit[1]!.includes('/') || /\.(tsx?|jsx?|swift|kt|java|py|go|rb|cs|vue|svelte)$/.test(hit[1]!)) out.add(hit[1]!);
  return [...out].slice(0, 8);
}

const bare = (p: string): string => p.replace(/^.+?: /, '').split('\\').join('/').replace(/^\.\//, '');

/**
 * Does this answer need the ONE widened re-call? Three triggers: the model reports missing context; it cites code it was not given (a finding's file is not
 * in the input); a finding's file and line cannot be located. Returns why, or undefined.
 */
export async function widenReason(r: { findings: SelfReviewResultFindings; missing?: string[] }, built: ReviewInput, locate?: (file: string, line?: number) => Promise<boolean>): Promise<string | undefined> {
  if (r.missing?.length) return `the model reported missing context (${r.missing.join('; ')})`;
  const given = new Set(built.given.map(bare));
  for (const f of r.findings) {
    if (!f.file) continue;
    if (!given.has(bare(f.file))) return `a finding cites ${f.file}, which was not in what the model was given`;
    const src = built.sources.find((s) => bare(s.path) === bare(f.file!));
    if (f.line !== undefined && src && f.line > src.content.replace(/\r?\n$/, '').split(/\r?\n/).length) return `a finding cites ${f.file}:${f.line}, past the end of the file`;
    if (locate && !(await locate(f.file, f.line).catch(() => false))) return `a finding's file and line (${f.file}${f.line ? `:${f.line}` : ''}) cannot be located`;
  }
  return undefined;
}
type SelfReviewResultFindings = Validation['findings'];

export interface SelfModeOptions {
  /** The Self mode section of the Review agent file. */
  instructions: string;
  record?: (key: string) => ActionRecorder | undefined;
}

/**
 * Self mode on the runner. A call without `built` (a caller that has no builder) falls back to the legacy prompt. At most ONE widened re-call; if it fails the
 * first answer stands and says so. Never throws.
 */
export function createSelfModeReviewer(deps: SelfReviewAsk, opts: SelfModeOptions): SelfReviewPort {
  const legacy = createSelfReviewer(deps);
  const once = async (input: SelfReviewInput, built: ReviewInput, action: string): Promise<SelfReviewResult> => {
    const rec = opts.record?.(input.key);
    const r = await runCall(SELF_REVIEW_CONTRACT, { built, ...(input.answered ? { answered: input.answered } : {}) }, { ask: (prompt) => deps.ask(prompt), scan: (text) => deps.scan(text), ...(rec ? { record: rec } : {}) }, { runId: input.key }, { instructions: opts.instructions, action });
    if (r.ok) return { ok: true, ...r.value, ...(r.model ? { model: r.model } : {}), ...(r.note ? { note: r.note } : {}) };
    if (r.kind === 'secret') return { ok: false, reason: 'a probable secret is in the change or the ticket, so nothing was sent to the model' };
    if (r.kind === 'malformed') return { ok: false, reason: `the model${r.model ? ` (${r.model})` : ''} answered, but not with the review's JSON` };
    return { ok: false, reason: r.reason, ...(r.code ? { code: r.code } : {}) };
  };
  const joined = (a: string | undefined, b: string): string => (a ? `${a}; ${b}` : b);
  return {
    async review(input) {
      if (!input.built) return legacy.review(input);
      try {
        const first = await once(input, input.built, 'self-review');
        if (!first.ok || !input.rebuild) return first;
        const why = await widenReason(first, input.built, input.locate);
        if (!why) return first;
        let wide: ReviewInput;
        try {
          // The files the model said it needed go in whole, not only one more call-graph level
          wide = await input.rebuild(true, namedPaths([...(first.missing ?? []), ...first.findings.map((f) => f.file ?? '')]));
        } catch (err) {
          return { ...first, note: joined(first.note, `the widened re-call could not be built: ${err instanceof Error ? err.message : String(err)}`) };
        }
        const second = await once(input, wide, 'self-review-widened');
        if (!second.ok) return { ...first, note: joined(first.note, `the widened re-call failed (${second.reason}); the first answer stands`) };
        return { ...second, widened: true, note: joined(second.note, `widened once: ${why}`) };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err), ...codeOf(err) };
      }
    },
  };
}
