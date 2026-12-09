// The action record. Every runner call and every tool call of a session appends ONE JSON line to `<run storage folder>/actions.jsonl`:
// run id, slot, action id, a hash of the inputs, model, tool, file, a short result (capped), outcome, tokens in and out, and the time. The focus panel's
// action lines read it (no narration tokens, no transcript scraping). Secrets never reach it: every text field goes through the existing sanitiser
// (resilience/report.ts `sanitizeSample`: tokens, addresses, e-mail and paths replaced) BEFORE the line is written, and the line is capped.
// Free of `vscode`. The file is a port, so tests record in memory.

import { createHash } from 'node:crypto';
import { sanitizeSample } from '../resilience/report.js';

export type ActionOutcome = 'ok' | 'refused' | 'error' | 'malformed' | 'killed' | 'warned' | 'submitted' | `stopped: ${string}`;

export interface ActionLine {
  t: string;
  runId: string;
  slot: string;
  action: string;
  inputsHash: string;
  model?: string;
  tool?: string;
  file?: string;
  result: string;
  outcome: ActionOutcome;
  tokensIn: number;
  tokensOut: number;
}

/** What a caller reports; the recorder adds the run id, the slot, the time and the sanitising. */
export interface ActionEntry {
  action: string;
  /** What the call was given (hashed, never stored). */
  inputs: string;
  model?: string;
  tool?: string;
  file?: string;
  result?: string;
  outcome: ActionOutcome;
  tokensIn?: number;
  tokensOut?: number;
}

/** What a runner step reports: an entry without the action and the inputs, which the runner fills in. */
export type ActionPart = Omit<ActionEntry, 'action' | 'inputs'>;

export interface RecordFile {
  append(path: string, line: string): Promise<void> | void;
}

export const RESULT_MAX = 240;
export const FIELD_MAX = 200;

export const hashInputs = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** The recorder's own cheap token estimate when a model gave no count: chars / 4 (the same rule as the rest of J.O.B.S). */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export class ActionRecorder {
  private inTotal = 0;
  private outTotal = 0;
  private lines = 0;

  constructor(
    private readonly file: RecordFile,
    /** The run's storage folder; the line goes to `<dir>/actions.jsonl`. */
    readonly dir: string,
    readonly runId: string,
    readonly slot: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get path(): string {
    return `${this.dir.replace(/[\\/]+$/, '')}/actions.jsonl`;
  }

  /** Same run, another slot. */
  forSlot(slot: string): ActionRecorder {
    const r = new ActionRecorder(this.file, this.dir, this.runId, slot, this.now);
    r.share(this);
    return r;
  }

  private parent?: ActionRecorder;
  private share(p: ActionRecorder): void {
    this.parent = p;
  }

  async append(e: ActionEntry): Promise<ActionLine> {
    const clean = (s: string | undefined, max: number): string | undefined => (s === undefined ? undefined : sanitizeSample(s, max));
    const line: ActionLine = {
      t: this.now().toISOString(),
      runId: this.runId,
      slot: this.slot,
      action: clean(e.action, FIELD_MAX)!,
      inputsHash: hashInputs(e.inputs),
      ...(e.model !== undefined ? { model: clean(e.model, FIELD_MAX)! } : {}),
      ...(e.tool !== undefined ? { tool: clean(e.tool, FIELD_MAX)! } : {}),
      ...(e.file !== undefined ? { file: clean(e.file, FIELD_MAX)! } : {}),
      result: clean(e.result ?? '', RESULT_MAX)!,
      outcome: e.outcome,
      tokensIn: Math.max(0, Math.round(e.tokensIn ?? 0)),
      tokensOut: Math.max(0, Math.round(e.tokensOut ?? 0)),
    };
    for (const r of [this, this.parent]) {
      if (!r) continue;
      r.inTotal += line.tokensIn;
      r.outTotal += line.tokensOut;
      r.lines += 1;
    }
    try {
      await this.file.append(this.path, JSON.stringify(line) + '\n');
    } catch {
      // a record that cannot be written never stops a run; the totals above still count it
    }
    return line;
  }

  totals(): { lines: number; tokensIn: number; tokensOut: number } {
    return { lines: this.lines, tokensIn: this.inTotal, tokensOut: this.outTotal };
  }
}

/** The production file port: creates the folder, appends. */
export const nodeRecordFile: RecordFile = {
  async append(path, line) {
    const { appendFile, mkdir } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, line, 'utf8');
  },
};

/** In memory (tests): the lines by path. */
export class MemoryRecordFile implements RecordFile {
  readonly files = new Map<string, string[]>();
  append(path: string, line: string): void {
    const l = this.files.get(path) ?? [];
    l.push(line);
    this.files.set(path, l);
  }
}
