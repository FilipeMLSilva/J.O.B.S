// Does J.O.B.S help or get in the way? Figures over the run journals (runJournal.ts), which code writes as each run goes: no model is asked and nothing is
// estimated. Per ticket: how many runs it took, whether it was delivered, and whether it had to be opened again. Per run: the time it worked and the time it
// waited for the person, the questions, how many of those the person simply waved through (the run stopped them for nothing), and the commands run twice.
// Pure apart from `readRuns`.

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JOURNAL_DIR, readJournal, type JournalEntry } from './runJournal.js';

/** Results that hand the work over. */
const DELIVERED = new Set(['delivered', 'verified', 'committed', 'already_committed']);
/** Questions a run asks because something is wrong, not because a decision is the person's (the plan, the validation, the commit). */
const TROUBLE = new Set(['tests', 'self-review', 'steps-open', 'dispute']);

export interface RunFacts {
  key: string;
  runId: string;
  start: number;
  end: number;
  /** The run's result kind; absent when it never ended (the window closed, or it still runs). */
  result?: string;
  reason?: string;
  delivered: boolean;
  /** Time spent at questions the person answered. */
  waitedMs: number;
  asked: number;
  /** Questions about trouble that the person let through as they were. */
  wavedThrough: { step: string; title: string }[];
  sentBack: number;
  commandMs: number;
  /** A command that had already passed in this run, run again. */
  repeated: { command: string; times: number; ms: number }[];
  timedOut: string[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function runFacts(entries: readonly JournalEntry[]): RunFacts | undefined {
  const first = entries[0];
  if (!first) return undefined;
  const end = entries.find((e) => e.kind === 'end');
  const f: RunFacts = {
    key: first.key,
    runId: first.runId,
    start: Date.parse(first.at),
    end: Date.parse((end ?? entries.at(-1)!).at),
    ...(end ? { result: str(end.data.kind), reason: str(end.data.text) } : {}),
    delivered: end !== undefined && DELIVERED.has(str(end.data.kind)),
    waitedMs: 0,
    asked: 0,
    wavedThrough: [],
    sentBack: 0,
    commandMs: 0,
    repeated: [],
    timedOut: [],
  };
  const open = new Map<string, { at: number; title: string }>();
  const passed = new Map<string, { command: string; again: number; ms: number }>();
  for (const e of entries) {
    const d = e.data;
    if (e.kind === 'gate' && d.event === 'asked') open.set(str(d.gateId), { at: Date.parse(e.at), title: str(d.title) });
    if (e.kind === 'gate' && d.event === 'answered') {
      const q = open.get(str(d.gateId));
      open.delete(str(d.gateId));
      if (d.auto) continue; // a mode answered: the person was not stopped
      f.asked++;
      if (q) f.waitedMs += Date.parse(e.at) - q.at;
      if (d.action === 'revise') f.sentBack++;
      // "Go on, not verified" is a decline the person made: the run went on, so more follows it than the end
      const wentOn = d.action === 'approve' || d.action === 'approve-subset' || (d.action === 'decline' && d.byPerson === true && str(d.step) === 'tests' && end?.data.kind !== 'uncommitted');
      if (TROUBLE.has(str(d.step)) && wentOn) f.wavedThrough.push({ step: str(d.step), title: q?.title ?? '' });
    }
    if (e.kind === 'command') {
      f.commandMs += num(d.ms);
      const command = str(d.command);
      if (d.timedOut) f.timedOut.push(command);
      const id = `${str(d.cwd)}\0${command}`;
      const had = passed.get(id);
      if (had) {
        had.again++;
        had.ms += num(d.ms);
      } else if (d.code === 0 && !d.timedOut) passed.set(id, { command, again: 0, ms: 0 });
    }
  }
  f.repeated = [...passed.values()].filter((p) => p.again > 0).map((p) => ({ command: p.command, times: p.again, ms: p.ms })).sort((a, b) => b.ms - a.ms);
  return f;
}

export interface Metrics {
  runs: number;
  tickets: number;
  delivered: number;
  /** Delivered by the first run, with no question about trouble and nothing sent back. */
  unaided: number;
  /** Tickets whose work went on after it was delivered. */
  reopened: string[];
  runsPerDelivered?: number;
  workedMs: number;
  waitedMs: number;
  asked: number;
  wavedThrough: { title: string; times: number }[];
  /** Runs that ended without handing anything over, by their reason's first sentence. */
  stops: { reason: string; times: number }[];
  /** Runs with no end: a closed window or a crash. */
  unended: number;
  repeatedMs: number;
  repeated: { command: string; times: number; ms: number }[];
  timedOut: { command: string; times: number }[];
}

const tally = <T extends string>(all: readonly T[]): { k: T; times: number }[] => {
  const n = new Map<T, number>();
  for (const x of all) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].map(([k, times]) => ({ k, times })).sort((a, b) => b.times - a.times);
};
/** The same reason in two tickets reads the same: its first sentence, with keys and numbers taken out. */
const gist = (s: string): string => (s.replace(/^J\.O\.B\.S:\s*/, '').split(/(?<=[.!?])\s|\n/)[0] ?? '').replace(/\b[A-Z][A-Z0-9_]+-\d+\b/g, 'KEY').replace(/\d+/g, 'N').trim().slice(0, 140) || '(no reason given)';

export function metricsOf(all: readonly RunFacts[]): Metrics {
  const byTicket = new Map<string, RunFacts[]>();
  for (const r of [...all].sort((a, b) => a.start - b.start)) byTicket.set(r.key, [...(byTicket.get(r.key) ?? []), r]);
  const done = [...byTicket].flatMap(([key, runs]) => {
    const at = runs.findIndex((r) => r.delivered);
    return at < 0 ? [] : [{ key, runs, at }];
  });
  const repeated = new Map<string, { command: string; times: number; ms: number }>();
  for (const r of all.flatMap((x) => x.repeated)) {
    const had = repeated.get(r.command) ?? { command: r.command, times: 0, ms: 0 };
    repeated.set(r.command, { command: r.command, times: had.times + r.times, ms: had.ms + r.ms });
  }
  const sum = (f: (r: RunFacts) => number): number => all.reduce((n, r) => n + f(r), 0);
  return {
    runs: all.length,
    tickets: byTicket.size,
    delivered: done.length,
    unaided: done.filter((d) => d.at === 0 && d.runs[0]!.wavedThrough.length === 0 && d.runs[0]!.sentBack === 0 && !d.runs[0]!.timedOut.length).length,
    reopened: done.filter((d) => d.runs.length > d.at + 1).map((d) => d.key),
    ...(done.length ? { runsPerDelivered: done.reduce((n, d) => n + d.at + 1, 0) / done.length } : {}),
    workedMs: sum((r) => Math.max(0, r.end - r.start - r.waitedMs)),
    waitedMs: sum((r) => r.waitedMs),
    asked: sum((r) => r.asked),
    wavedThrough: tally(all.flatMap((r) => r.wavedThrough.map((w) => gist(w.title)))).map(({ k, times }) => ({ title: k, times })),
    stops: tally(all.filter((r) => r.result !== undefined && !r.delivered).map((r) => gist(r.reason ?? ''))).map(({ k, times }) => ({ reason: k, times })),
    unended: all.filter((r) => r.result === undefined).length,
    repeatedMs: [...repeated.values()].reduce((n, r) => n + r.ms, 0),
    repeated: [...repeated.values()].sort((a, b) => b.ms - a.ms),
    timedOut: tally(all.flatMap((r) => r.timedOut)).map(({ k, times }) => ({ command: k, times })),
  };
}

/** Every run that began at or after `since`. A journal that cannot be read is counted, never guessed at. */
export function readRuns(storageDir: string, since: number): { runs: RunFacts[]; unread: number } {
  const root = join(storageDir, JOURNAL_DIR);
  const runs: RunFacts[] = [];
  let unread = 0;
  const names = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  for (const key of names(root)) {
    for (const file of names(join(root, key)).filter((f) => f.endsWith('.jsonl'))) {
      const p = join(root, key, file);
      try {
        if (statSync(p).mtimeMs < since) continue;
        const f = runFacts(readJournal(p).entries);
        if (f && f.start >= since) runs.push(f);
        else if (!f) unread++;
      } catch {
        unread++;
      }
    }
  }
  return { runs, unread };
}

const time = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
const of = (n: number, all: number): string => (all ? `${n} of ${all} (${Math.round((100 * n) / all)}%)` : '0');
const top = <T>(list: readonly T[], line: (x: T) => string, max = 5): string[] => list.slice(0, max).map((x) => `- ${line(x)}`);

/** The part of the report about the runs, as Markdown. */
export function metricsMarkdown(m: Metrics, unread = 0): string {
  if (!m.runs) return `## Does J.O.B.S help?\n\nNo run began in this period.${unread ? ` ${unread} run journal(s) could not be read.` : ''}`;
  const block = (title: string, lines: string[]): string[] => (lines.length ? ['', `**${title}**`, '', ...lines] : []);
  return [
    '## Does J.O.B.S help?',
    '',
    `| | |`,
    '| --- | --- |',
    `| Tickets handed over | ${of(m.delivered, m.tickets)} |`,
    `| In one run, with no trouble on the way | ${of(m.unaided, m.delivered)} |`,
    ...(m.runsPerDelivered ? [`| Runs until a ticket was handed over | ${m.runsPerDelivered.toFixed(1)} |`] : []),
    `| Worked on again after that | ${m.reopened.length ? m.reopened.join(', ') : 'none'} |`,
    `| J.O.B.S worked | ${time(m.workedMs)} |`,
    `| It waited for you | ${time(m.waitedMs)}, at ${m.asked} question(s) |`,
    `| Commands run again after they had passed | ${time(m.repeatedMs)} |`,
    ...(m.unended ? [`| Runs with no end (closed window, crash, or still running) | ${m.unended} |`] : []),
    ...block('Stopped you for nothing (you let it through as it was)', top(m.wavedThrough, (w) => `${w.times}x ${w.title}`)),
    ...block('Why runs ended with nothing handed over', top(m.stops, (s) => `${s.times}x ${s.reason}`)),
    ...block('Commands that reached their time limit', top(m.timedOut, (t) => `${t.times}x \`${t.command}\``)),
    ...block('Commands run again most', top(m.repeated, (r) => `\`${r.command}\`: ${r.times}x more, ${time(r.ms)}`)),
    ...(unread ? ['', `${unread} run journal(s) could not be read.`] : []),
  ].join('\n');
}
