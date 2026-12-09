// Item 4: the fixed handoff REPORT a role agent returns, and the short entry it becomes in the master chat. The shape is the
// prompt `handoff-report` (jobs-expose/prompts/, exposed like every prompt); the built-in copy below is used when the sidecar cannot
// be asked. The full transcript never enters the master: it stays on disk and the entry links to it. `vscode`-free.

import { tunable } from '../resilience/tunables.js';
import type { HandoffStatus } from '../context/types.js';

export const HANDOFF_REPORT_ID = 'handoff-report';

// A handoff is written like a next-session report, for whoever picks the work up cold: what was done, the exact next step,
// what it waits on, and the links. The keys are unchanged (the parser and the entry read them).
export const DEFAULT_REPORT_TEMPLATE = [
  'STATUS: done | blocked | failed',
  'MILESTONE: the milestone you reached, one line',
  'SUMMARY: what was done and what changed, as the top of a next-session report; at most {{REPORT_CAP}} characters in all',
  'OUTPUTS: the links, one per line: files, pull requests, drafts, traces, each with its path or URL',
  'OPEN: what this waits on (a decision, a person, a check), one per line, or none',
  'NEXT: the exact next step, one line, written so the next session can start from it cold',
  'Do not paste diffs, logs or transcripts into the report; they stay on disk and the entry links to them. Ticket {{TICKET}}, role {{ROLE}}.',
].join('\n');

export interface HandoffReport {
  status: HandoffStatus;
  milestone: string;
  summary: string;
  outputs: string[];
  open: string[];
  next: string;
  /** True when the agent answered in the fixed shape; false when the entry was built from free text. */
  shaped: boolean;
}

const KEYS = ['STATUS', 'MILESTONE', 'SUMMARY', 'OUTPUTS', 'OPEN', 'NEXT'] as const;
type Key = (typeof KEYS)[number];
const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();
const lines = (s: string): string[] =>
  s
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*\s]+/, '').trim())
    .filter((l) => l && !/^none\.?$/i.test(l));

/** The report an agent wrote, or undefined when it did not use the fixed shape (no `STATUS:` line). */
export function parseReport(text: string): HandoffReport | undefined {
  const fields: Partial<Record<Key, string>> = {};
  let current: Key | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(STATUS|MILESTONE|SUMMARY|OUTPUTS|OPEN|NEXT)\s*:\s*(.*)$/i.exec(raw);
    if (m) {
      current = m[1]!.toUpperCase() as Key;
      fields[current] = m[2] ?? '';
    } else if (current) {
      fields[current] = `${fields[current]}\n${raw}`;
    }
  }
  const st = /done|blocked|failed/i.exec(fields.STATUS ?? '')?.[0]?.toLowerCase();
  if (!st) return undefined;
  return {
    status: st as HandoffStatus,
    milestone: flat(fields.MILESTONE ?? ''),
    summary: flat(fields.SUMMARY ?? ''),
    outputs: lines(fields.OUTPUTS ?? ''),
    open: lines(fields.OPEN ?? ''),
    next: flat(fields.NEXT ?? ''),
    shaped: true,
  };
}

/** A report built from a runner that returns free text (the guarded J.O.B.S tools): the first part of it, flattened. Not a fallback: that is how these runners answer. */
export function reportFromText(text: string, milestone: string, status: HandoffStatus = 'done'): HandoffReport {
  return { status, milestone, summary: flat(text).slice(0, tunable('handoff.reportMaxChars')), outputs: [], open: [], next: '', shaped: false };
}

/** The master's entry: short, one block, capped. */
export function entryText(r: HandoffReport): string {
  const cap = tunable('handoff.reportMaxChars');
  const parts = [`${r.status.toUpperCase()}${r.milestone ? ` at "${r.milestone}"` : ''}: ${r.summary || 'no summary given'}`];
  if (r.outputs.length) parts.push(`Outputs: ${r.outputs.slice(0, 4).join('; ')}.`);
  if (r.open.length) parts.push(`Open: ${r.open.slice(0, 3).join('; ')}.`);
  if (r.next) parts.push(`Next: ${r.next}`);
  const text = parts.join(' ');
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}
