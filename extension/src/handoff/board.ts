// Items 4 and 10: handoffs from the master @jobs session to role agents.
//
// - The BRIEF is fixed (brief.ts): goal, inputs, constraints, milestones, report shape and size cap.
// - The REPORT is fixed (report.ts) and enters the master as ONE short entry. The full transcript (brief, raw output) goes to a file on
//   disk, linked from the entry; it never enters the master.
// - A handoff for the same role and ticket that is still fresh (`handoff.freshMinutes`) is RESUMED: same id, the earlier report in the
//   brief, the transcript appended. Only a running one is refused (no second agent on the same work).
// - Completions are BATCHED (item 10): the events of one milestone coalesce and the master hears once per milestone, not once per
//   agent event.
//
// The runners are the existing role runners, reached through the guarded J.O.B.S tools (runners.ts); this file rewrites no pipeline.
// A runner that fails leaves a failed entry, a transcript and a breakage report. `vscode`-free.

import { resilience } from '../resilience/report.js';
import { tunable } from '../resilience/tunables.js';
import type { MasterStore } from '../context/store.js';
import type { HandoffEntry, HandoffRole } from '../context/types.js';
import { renderBrief, DEFAULT_TEMPLATES, type BriefInput, type Templates } from './brief.js';
import { entryText, parseReport, reportFromText, type HandoffReport } from './report.js';
import { GOAL_MAX_CHARS } from '../review/siblings.js';

export interface RunHooks {
  /** The agent reached or worked on a milestone. Events of one milestone are batched into one master entry. */
  milestone(name: string, note?: string): void;
}

export interface RoleRunner {
  /** Runs the work; resolves with the agent's raw answer. `shaped` runners answer in the fixed report shape. */
  run(brief: string, input: BriefInput, hooks: RunHooks): Promise<string>;
  /** True when the runner is an agent told to follow the report shape; false for a tool that returns plain text. */
  shaped?: boolean;
}

export interface TranscriptPort {
  path(id: string): string;
  append(id: string, text: string): void;
  /** The newest `maxChars` of a transcript (a dedicated handoff chat loads a bounded slice). Absent: the chat loads none. */
  tail?(id: string, maxChars: number): string;
}

export interface BoardDeps {
  store: MasterStore;
  now(): number;
  /** The brief and report prompts: the exposed overrides when valid, else the built-in copies. */
  templates(): Promise<Templates | undefined>;
  transcripts: TranscriptPort;
  runner(role: HandoffRole): RoleRunner | undefined;
  trace(line: string): void;
}

export interface StartInput {
  /** Resume exactly this handoff (a dedicated handoff chat is bound to one), whatever its age; it must still not be running. */
  id?: string;
  role: HandoffRole;
  ticket: string;
  goal: string;
  inputs?: string[];
  constraints?: string[];
  milestones?: string[];
}

export interface StartResult {
  entry: HandoffEntry;
  /** `started`, `resumed`, or `refused` (one is already running). */
  how: 'started' | 'resumed' | 'refused';
  report?: HandoffReport;
  message?: string;
}

interface Batch {
  name: string;
  notes: string[];
}

export class HandoffBoard {
  /** The open batch per handoff id. */
  private batches = new Map<string, Batch>();

  constructor(private readonly deps: BoardDeps) {}

  /** The entry for this role and ticket that is fresh enough to resume, if any. */
  findFresh(role: HandoffRole, ticket: string): HandoffEntry | undefined {
    const limit = tunable('handoff.freshMinutes') * 60_000;
    const now = this.deps.now();
    return [...this.deps.store.get().handoffs].reverse().find((h) => h.role === role && h.ticket === ticket && now - h.updatedAt <= limit);
  }

  /** The newest entry for this role and ticket, however old. A dedicated handoff chat reopens it by title (`Review - PR-12`). */
  latest(role: HandoffRole, ticket: string): HandoffEntry | undefined {
    return [...this.deps.store.get().handoffs].reverse().find((h) => h.role === role && h.ticket === ticket);
  }

  /**
   * Item 12: makes sure the handoff for this role and ticket exists WITHOUT running anything, so a dedicated chat can open on
   * it and the master sees it. An existing one is returned as it is. A new one is a normal board entry (same id scheme, brief in its
   * transcript, a link) that says nothing has run yet; it is `blocked` so it never counts as work in flight.
   */
  async open(input: StartInput): Promise<{ entry: HandoffEntry; created: boolean }> {
    const { store, now } = this.deps;
    const known = input.id ? store.get().handoffs.find((h) => h.id === input.id) : this.latest(input.role, input.ticket);
    if (known) return { entry: known, created: false };
    const id = `h-${input.role}-${input.ticket}-${now().toString(36)}`;
    const entry: HandoffEntry = {
      id,
      role: input.role,
      ticket: input.ticket,
      status: 'blocked',
      startedAt: now(),
      updatedAt: now(),
      resumed: 0,
      report: 'Opened in its own chat; nothing has run yet.',
      milestone: 'opened in its own chat',
      milestones: [{ name: 'opened in its own chat', at: now(), note: '' }],
      transcript: this.deps.transcripts.path(id),
      ...(input.goal && input.goal !== input.ticket ? { goal: input.goal.slice(0, GOAL_MAX_CHARS) } : {}),
    };
    store.update((s) => {
      s.handoffs.push(entry);
      const max = tunable('handoff.entriesMax');
      if (s.handoffs.length > max) s.handoffs.splice(0, s.handoffs.length - max);
    });
    store.addLink(`handoff ${input.role} ${input.ticket}`, entry.transcript);
    const exposed = await this.deps.templates().catch(() => undefined);
    const brief = renderBrief(exposed ?? DEFAULT_TEMPLATES, { role: input.role, ticket: input.ticket, goal: input.goal || input.ticket });
    this.deps.transcripts.append(id, `
## ${new Date(now()).toISOString()} opened in its own chat

### Brief

${brief}
`);
    this.deps.trace(`[jobs-handoff] opened ${input.role} on ${input.ticket} in its own chat (${id})`);
    return { entry, created: true };
  }

  /**
   * What the person concluded or approved in a dedicated handoff chat goes back to the master as ONE short entry: one milestone
   * batch (the existing batching), the report line, and the decisions log. Returns the entry, or undefined for an unknown id.
   */
  concludeInChat(id: string, line: string): HandoffEntry | undefined {
    const h = this.deps.store.get().handoffs.find((x) => x.id === id);
    if (!h) return undefined;
    const text = line.replace(/\s+/g, ' ').trim().slice(0, tunable('handoff.chatConclusionChars'));
    if (!text) return h;
    this.milestone(id, 'decided in chat', text);
    this.flush(id);
    const cap = tunable('handoff.reportMaxChars');
    this.deps.store.update((s) => {
      const x = s.handoffs.find((y) => y.id === id);
      if (!x) return;
      const base = x.report.replace(/ Chat: .*$/s, '');
      x.report = `${base} Chat: ${text}`.slice(0, cap);
    });
    return this.deps.store.get().handoffs.find((x) => x.id === id);
  }

  /** Feed one milestone event; the master is told once per milestone (item 10). */
  milestone(id: string, name: string, note = ''): void {
    const open = this.batches.get(id);
    if (open && open.name !== name) this.flush(id);
    const b = this.batches.get(id) ?? { name, notes: [] };
    if (note && !b.notes.includes(note)) b.notes.push(note);
    this.batches.set(id, b);
  }

  /** Write the open batch as one entry on the handoff. */
  flush(id: string): void {
    const b = this.batches.get(id);
    if (!b) return;
    this.batches.delete(id);
    const at = this.deps.now();
    this.deps.store.update((s) => {
      const h = s.handoffs.find((x) => x.id === id);
      if (!h) return;
      h.milestones.push({ name: b.name, at, note: b.notes.join('; ').slice(0, 200) });
      h.milestone = b.name;
      h.updatedAt = at;
    });
  }

  async start(input: StartInput): Promise<StartResult> {
    const { store, now } = this.deps;
    const bound = input.id ? store.get().handoffs.find((h) => h.id === input.id) : undefined;
    const fresh = bound ?? this.findFresh(input.role, input.ticket);
    if (fresh?.status === 'running') {
      return { entry: fresh, how: 'refused', message: `${input.role} is already working on ${input.ticket}; its report arrives when it reaches a milestone.` };
    }
    const runner = this.deps.runner(input.role);
    const id = fresh?.id ?? `h-${input.role}-${input.ticket}-${now().toString(36)}`;
    const how = fresh ? 'resumed' : 'started';
    const entry: HandoffEntry = fresh ?? { id, role: input.role, ticket: input.ticket, status: 'running', startedAt: now(), updatedAt: now(), resumed: 0, report: '', milestones: [], transcript: this.deps.transcripts.path(id) };
    store.update((s) => {
      const i = s.handoffs.findIndex((h) => h.id === id);
      const next: HandoffEntry = { ...entry, status: 'running', updatedAt: now(), resumed: entry.resumed + (fresh ? 1 : 0), ...(input.goal && input.goal !== input.ticket ? { goal: input.goal.slice(0, GOAL_MAX_CHARS) } : {}) };
      if (i >= 0) s.handoffs[i] = next;
      else s.handoffs.push(next);
      const max = tunable('handoff.entriesMax');
      if (s.handoffs.length > max) s.handoffs.splice(0, s.handoffs.length - max);
    });
    store.addLink(`handoff ${input.role} ${input.ticket}`, entry.transcript);
    if (!runner) return this.finish(id, input, how, reportFromText(`No runner is wired for the ${input.role} role in this window.`, 'not started', 'failed'), '', true);

    let templates = DEFAULT_TEMPLATES;
    const exposed = await this.deps.templates().catch(() => undefined);
    if (exposed) templates = exposed;
    const brief = renderBrief(templates, { ...input, ...(fresh && fresh.report ? { resume: { report: fresh.report, milestone: fresh.milestone } } : {}) });
    this.deps.transcripts.append(id, `\n## ${new Date(now()).toISOString()} ${how}\n\n### Brief\n\n${brief}\n`);
    this.deps.trace(`[jobs-handoff] ${how} ${input.role} on ${input.ticket} (${id})`);

    let raw = '';
    try {
      raw = await runner.run(brief, input, { milestone: (name, note) => this.milestone(id, name, note) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.transcripts.append(id, `\n### Failed\n\n${message}\n`);
      resilience.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: `handoff-${input.role}`, via: 'none', stage: 'handoff', sample: message });
      return this.finish(id, input, how, reportFromText(`The ${input.role} agent failed: ${message}`, 'failed', 'failed'), '', true);
    }
    this.deps.transcripts.append(id, `\n### Output\n\n${raw}\n`);
    let report = parseReport(raw);
    if (!report) {
      if (runner.shaped) {
        // An agent told to answer in the fixed shape did not: the entry is built mechanically from its text, and it is reported.
        resilience.report({ kind: 'summary_template', outcome: 'fell-back', attempts: 1, via: 'template', stage: 'handoff-report', subject: input.role });
      }
      report = reportFromText(raw, 'finished');
    }
    return this.finish(id, input, how, report, raw, false);
  }

  private finish(id: string, input: StartInput, how: 'started' | 'resumed', report: HandoffReport, _raw: string, failed: boolean): StartResult {
    if (!this.batches.has(id)) this.milestone(id, report.milestone || (failed ? 'failed' : 'finished'), report.summary.slice(0, 80));
    this.flush(id);
    const text = entryText(report);
    this.deps.store.update((s) => {
      const h = s.handoffs.find((x) => x.id === id);
      if (!h) return;
      h.status = failed ? 'failed' : report.status;
      h.report = text;
      h.updatedAt = this.deps.now();
      if (report.milestone) h.milestone = report.milestone;
    });
    // A delivered ticket is a compaction boundary (item 5): the report says so by outputs that name a pull request.
    if (!failed && report.status === 'done' && /pull request|\bPR\b|#\d+/i.test(`${report.milestone} ${report.outputs.join(' ')}`) && input.role === 'dev-writer') {
      this.deps.store.noteTicket(input.ticket, 'delivered (PR opened)');
    } else if (!failed) {
      this.deps.store.noteTicket(input.ticket, `${input.role}: ${report.status}`);
    }
    const entry = this.deps.store.get().handoffs.find((x) => x.id === id) as HandoffEntry;
    return { entry, how, report };
  }
}
