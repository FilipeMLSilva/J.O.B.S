//every answer to a J.O.B.S question, as one JSON line: the context, the question, the
// options (ids and labels, the recommended one marked), what was chosen, by whom and where. A pipeline question, a disputed finding, a live action and
// an agent's own question (jobsAsk) are all recorded the same way, from the cockpit's card, the chat or autonomy. Questions a run closed by itself (its
// end, a re-plan) are no decisions and are not recorded. Append-only, on this machine, never sent anywhere: it is what RLCD calibrates on.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { chosenOf, questionOf } from '../devagent/pipeline/question.js';
import { maskSecrets } from '../record/masking.js';
import type { GateAnswer, GateRegistry, PendingGate } from '../devagent/pipeline/gates.js';

export const DECISION_LOG_FILE = 'decisions.jsonl';
const CONTEXT_MAX = 4_000;
const WORDS_MAX = 2_000;
const LOG_MAX_BYTES = 4 * 1024 * 1024;

export type DecisionBy = 'person' | 'autonomy' | 'agent';

export interface DecisionRecord {
  v: 1;
  at: string;
  key: string;
  step: string;
  kind: 'decision' | 'validation';
  gateId: string;
  runId: string;
  context: string;
  question: string;
  select: 'one' | 'many';
  options: { id: string; label: string; recommended?: true }[];
  chosen: string[];
  items?: string[];
  words?: string;
  /** The recommended option was the one taken (the calibration signal). */
  tookRecommended: boolean;
  by: DecisionBy;
  via: string;
  /** How long the question waited for its answer. */
  waitedMs: number;
}

/** Who answered, from the surface the registry was told. Undefined: no decision (a run closing its questions, a re-plan replacing them). */
export function decisionBy(via: string, a: GateAnswer): DecisionBy | undefined {
  if (a.action === 'approve' && a.auto) return 'autonomy';
  if (/^the agent\b/.test(via)) return 'agent';
  if (/^(the cockpit|the chat|the popup)\b/.test(via)) return 'person';
  return undefined;
}

/** The record of one answered question. Pure. Undefined when the answer is no decision. */
export function decisionOf(g: PendingGate, a: GateAnswer, via: string, now: number): DecisionRecord | undefined {
  const by = decisionBy(via, a);
  if (!by) return undefined;
  const q = questionOf(g);
  const c = chosenOf(q, a);
  const recommended = q.options.filter((o) => o.recommended).map((o) => o.id);
  return {
    v: 1,
    at: new Date(now).toISOString(),
    key: g.key,
    step: g.step,
    kind: q.kind,
    gateId: g.gateId,
    runId: g.runId,
    context: maskSecrets(q.context).slice(0, CONTEXT_MAX),
    question: maskSecrets(q.question),
    select: q.select,
    options: q.options.map((o) => ({ id: o.id, label: o.label, ...(o.recommended ? { recommended: true as const } : {}) })),
    chosen: c.chosen,
    ...(c.items ? { items: c.items } : {}),
    ...(c.words ? { words: maskSecrets(c.words).slice(0, WORDS_MAX) } : {}),
    tookRecommended: c.chosen.length > 0 && c.chosen.every((id) => recommended.includes(id)),
    by,
    via,
    waitedMs: Math.max(0, now - g.openedAt),
  };
}

/** The log on disk. A write that fails loses that line, never the answer (the registry has answered already). */
export class DecisionLog {
  constructor(
    private readonly file: string,
    private readonly trace: (line: string) => void = () => undefined,
    private readonly maxBytes = LOG_MAX_BYTES,
  ) {}

  /** A full log becomes `<file>.1` (the one before it goes), so two files at most are kept. */
  private rotate(): void {
    try {
      if (fs.statSync(this.file).size > this.maxBytes) fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      // no log yet, or another window holds it: it is turned at a later answer
    }
  }

  append(r: DecisionRecord): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.rotate();
      fs.appendFileSync(this.file, `${JSON.stringify(r)}\n`, 'utf8');
    } catch (err) {
      this.trace(`[jobs-decisions] the decision on ${r.key} (${r.step}) could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The newest `limit` records (a torn or foreign line is skipped). */
  read(limit = 500): DecisionRecord[] {
    let text = '';
    for (const file of [`${this.file}.1`, this.file]) {
      try {
        text += fs.readFileSync(file, 'utf8');
      } catch {
        // not there
      }
    }
    const out: DecisionRecord[] = [];
    for (const line of text.split('\n').slice(-limit - 1)) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as DecisionRecord;
        if (r && r.v === 1 && typeof r.key === 'string' && Array.isArray(r.chosen)) out.push(r);
      } catch {
        // a torn line
      }
    }
    return out.slice(-limit);
  }
}

/** Records every answer of `registry` in `log`. Returns the unsubscribe. */
export function bindDecisionLog(registry: Pick<GateRegistry, 'subscribe'>, log: Pick<DecisionLog, 'append'>, now: () => number = Date.now): () => void {
  return registry.subscribe({
    onClose: (g, a, via) => {
      const r = decisionOf(g, a, via ?? '', now());
      if (r) log.append(r);
    },
  });
}

/**
 * A choice made on a card that is no J.O.B.S question (Resume the run, Confirm the steps, Adopt the pull request...): recorded the same way, its step
 * `card:<state>`, so RLCD sees every decision the person makes in the cockpit. Pure. Undefined: nothing was chosen.
 */
export function cardDecisionOf(c: { key: string; state: string; question: string; context?: string; options: { id: string; label: string; recommended?: boolean }[]; chosen: string[]; now: number }): DecisionRecord | undefined {
  if (!c.chosen.length || !c.options.length) return undefined;
  const recommended = c.options.filter((o) => o.recommended).map((o) => o.id);
  return {
    v: 1,
    at: new Date(c.now).toISOString(),
    key: c.key,
    step: `card:${c.state}`,
    kind: 'decision',
    gateId: '',
    runId: '',
    context: (c.context ?? '').slice(0, CONTEXT_MAX),
    question: c.question.slice(0, 600),
    select: 'one',
    options: c.options.slice(0, 20).map((o) => ({ id: o.id.slice(0, 200), label: o.label.slice(0, 200), ...(o.recommended ? { recommended: true as const } : {}) })),
    chosen: c.chosen.slice(0, 20),
    tookRecommended: c.chosen.every((id) => recommended.includes(id)),
    by: 'person',
    via: 'the cockpit',
    waitedMs: 0,
  };
}

let current: DecisionLog | undefined;
/** The window's decision log (set once at activation). */
export const setDecisionLog = (log: DecisionLog | undefined): void => void (current = log);
export const decisionLog = (): DecisionLog | undefined => current;
