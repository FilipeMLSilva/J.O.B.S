// Caveat 4: the acceptance criteria as a checklist for active work and reviews. One mark per ticket and criterion: the pipeline's criteria
// checker and the review agent (`jobs_markCriteria`) record their verdicts, and the person can override any of them in the cockpit. The
// person's own mark always wins; among the agents, the newest verdict counts. A criterion is matched by its text (the list can be edited on
// the ticket), then by its place. Pure of the editor (`vscode`-free); persistence is a port.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileSyncResilient } from '../resilience/storage.js';

export type MarkState = 'met' | 'not' | 'partial';
export type MarkBy = 'checker' | 'reviewer' | 'you' | 'proof';

/**
 * A criterion
 * verified outside the checker. `by`: `jobs` J.O.B.S's own code found it in its run record; `ai` a chat agent gave evidence code checked (a run record entry, a CI
 * run); `person` the person attested it in J.O.B.S's own question. `checked` is what code verified, in words; `sha256` the file's, for a file.
 */
export const HANDED_OVER = 'handed over to PO mode as draft(s) ';
/** Is this criterion "met" only because its work went to the product owner? Nothing was built or tested for it here, and what J.O.B.S publishes says so. */
export const isHandedOver = (v: { met: boolean; reason: string; proof?: unknown }): boolean => v.met && !v.proof && v.reason.startsWith(HANDED_OVER);

export interface CriterionProof {
  by: 'jobs' | 'ai' | 'person';
  /** Who, in words: "J.O.B.S (its run record)", "the Dev chat (AI)", "you (Ana Costa)". */
  who: string;
  kind: 'run' | 'ci' | 'file' | 'link' | 'note';
  /** The evidence: `<runId>#<seq>`, a CI run's address, a file's path, a link; for a note, empty. */
  ref: string;
  /** What was tested and how it came out, in the prover's words. */
  what: string;
  checked: string;
  sha256?: string;
  at: number;
  /** For a `run` proof, when the command ran (the evidence's time; `at` is when the proof was given) and where (its cwd). */
  evidenceAt?: number;
  cwd?: string;
}

export interface CriterionMark {
  state: MarkState;
  by: MarkBy;
  at: number;
  /** One line: why (the checker's or reviewer's reason). */
  note?: string;
  /** Set on a `proof` mark. */
  proof?: CriterionProof;
}

interface Stored {
  /** The criterion's text when it was marked (matching survives a reordered list). */
  text: string;
  index: number;
  agent?: CriterionMark;
  you?: CriterionMark;
  /** Verified outside the checker (it beats the agents' verdicts; your own mark still beats it). */
  proof?: CriterionMark;
}

export interface MarksStore {
  load(): Record<string, Stored[]>;
  save(all: Record<string, Stored[]>): void;
}

export class MemoryMarksStore implements MarksStore {
  private all: Record<string, Stored[]> = {};
  load(): Record<string, Stored[]> {
    return JSON.parse(JSON.stringify(this.all)) as Record<string, Stored[]>;
  }
  save(all: Record<string, Stored[]>): void {
    this.all = JSON.parse(JSON.stringify(all)) as Record<string, Stored[]>;
  }
}

export const MARKS_FILE = 'criteria-marks.json';

export class FileMarksStore implements MarksStore {
  constructor(private readonly dir: string) {}
  load(): Record<string, Stored[]> {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, MARKS_FILE), 'utf8')) as { version?: number; keys?: unknown };
      return raw.version === 1 && raw.keys && typeof raw.keys === 'object' ? (raw.keys as Record<string, Stored[]>) : {};
    } catch {
      return {};
    }
  }
  save(all: Record<string, Stored[]>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileSyncResilient('criteria marks', path.join(this.dir, MARKS_FILE), JSON.stringify({ version: 1, keys: all }));
    } catch {
      // A lost mark is a convenience lost, never data: the checker or the person marks it again.
    }
  }
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** The verdict a criterion label from an agent points at: `ACC-2`, `AC 2`, `2`, `#2` are the 2nd; otherwise the text decides. */
export function criterionIndex(label: string, rows: readonly { text: string }[]): number | undefined {
  const t = label.trim();
  const byText = rows.findIndex((r) => norm(r.text) === norm(t) || (norm(t).length > 12 && norm(r.text).startsWith(norm(t))));
  if (byText >= 0) return byText;
  const num = /^(?:acc?|ac|criterion|#)?[\s#:-]*(\d{1,3})\b/i.exec(t) ?? /\b(?:acc?|ac)[\s#:-]*(\d{1,3})\b/i.exec(t);
  if (!num) return undefined;
  const n = Number(num[1]) - 1;
  return n >= 0 && n < rows.length ? n : undefined;
}

export class CriteriaMarks {
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly store: MarksStore,
    private readonly now: () => number = Date.now,
  ) {}

  onChange(l: () => void): { dispose(): void } {
    this.listeners.add(l);
    return { dispose: () => void this.listeners.delete(l) };
  }

  private write(key: string, rows: readonly { text: string }[], index: number, mark: CriterionMark | undefined, slot: 'agent' | 'you' | 'proof'): void {
    const all = this.store.load();
    const k = key.toUpperCase();
    const list = all[k] ?? [];
    const text = rows[index]?.text ?? '';
    let entry = list.find((e) => norm(e.text) === norm(text)) ?? list.find((e) => e.index === index && !rows.some((r) => norm(r.text) === norm(e.text)));
    if (!entry) {
      entry = { text, index };
      list.push(entry);
    }
    entry.text = text;
    entry.index = index;
    if (mark) entry[slot] = mark;
    else delete entry[slot];
    all[k] = list;
    this.store.save(all);
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // a listener never breaks the store
      }
    }
  }

  /** An agent's verdicts (checker or reviewer) on the ticket's criteria. Labels that point at no criterion are returned, not guessed. */
  fromAgent(key: string, rows: readonly { text: string }[], verdicts: readonly { acc: string; state: MarkState; note?: string }[], by: Exclude<MarkBy, 'you'>): { marked: number; unmatched: string[] } {
    const unmatched: string[] = [];
    let marked = 0;
    for (const v of verdicts) {
      const i = criterionIndex(v.acc, rows);
      if (i === undefined) {
        unmatched.push(v.acc);
        continue;
      }
      this.write(key, rows, i, { state: v.state, by, at: this.now(), ...(v.note ? { note: v.note.slice(0, 300) } : {}) }, 'agent');
      marked++;
    }
    return { marked, unmatched };
  }

  /** The person's click: met <-> not met (a criterion the agent left partial or unmarked becomes met first). */
  toggle(key: string, rows: readonly { text: string }[], index: number): CriterionMark | undefined {
    if (index < 0 || index >= rows.length) return undefined;
    const current = this.marksFor(key, rows)[index];
    const next: CriterionMark = { state: current?.state === 'met' ? 'not' : 'met', by: 'you', at: this.now() };
    this.write(key, rows, index, next, 'you');
    return next;
  }

  /** A criterion verified outside the checker, with its proof: met. Answers the index it was recorded at, or undefined when `acc` points at none. */
  prove(key: string, rows: readonly { text: string }[], acc: string, proof: CriterionProof): number | undefined {
    const i = criterionIndex(acc, rows);
    if (i === undefined) return undefined;
    this.write(key, rows, i, { state: 'met', by: 'proof', at: proof.at, note: proofNote(proof), proof }, 'proof');
    return i;
  }

  /** Each row's proof, in order (undefined where there is none). */
  proofsFor(key: string, rows: readonly { text: string }[]): (CriterionProof | undefined)[] {
    const list = this.store.load()[key.toUpperCase()] ?? [];
    return rows.map((r, i) => (list.find((x) => norm(x.text) === norm(r.text)) ?? list.find((x) => x.index === i && !rows.some((o) => norm(o.text) === norm(x.text))))?.proof?.proof);
  }

  /** The person's override is dropped, so the agent's verdict shows again. */
  clearYours(key: string, rows: readonly { text: string }[], index: number): void {
    this.write(key, rows, index, undefined, 'you');
  }

  /** The texts of the criteria that are met: proved, not partly met and not handed over. */
  metTexts(key: string): string[] {
    return (this.store.load()[key.toUpperCase()] ?? []).filter((e) => ((m) => m?.state === 'met' && !m.note?.startsWith(HANDED_OVER))(e.you ?? e.proof ?? e.agent)).map((e) => e.text);
  }

  /** The mark of each row, in order: yours if you set one, else the agent's, else none. */
  marksFor(key: string, rows: readonly { text: string }[]): (CriterionMark | undefined)[] {
    const list = this.store.load()[key.toUpperCase()] ?? [];
    return rows.map((r, i) => {
      const e = list.find((x) => norm(x.text) === norm(r.text)) ?? list.find((x) => x.index === i && !rows.some((o) => norm(o.text) === norm(x.text)));
      return e?.you ?? e?.proof ?? e?.agent;
    });
  }
}

const PROOF_BY: Readonly<Record<CriterionProof['by'], string>> = { jobs: 'Proven by J.O.B.S', ai: 'Verified by AI, checked by J.O.B.S', person: 'Verified by a person' };

/** A proof in one line: who (AI or human, said plainly), what, and what code checked. */
export function proofNote(p: CriterionProof): string {
  return `${PROOF_BY[p.by]} (${p.who}): ${p.what}${p.ref ? ` [${p.kind}: ${p.ref}]` : ''}. Checked: ${p.checked}`;
}

let current: CriteriaMarks | undefined;
export function setCriteriaMarks(m: CriteriaMarks | undefined): void {
  current = m;
}
/** The window's one marks store, or undefined before the cockpit registered it (then nothing is recorded). */
export function criteriaMarks(): CriteriaMarks | undefined {
  return current;
}
