// The research engine as the PO actions and the panel use it (`PoResearchPort`). It reads the ticket's text, decides which repository (Dev's mapping, else ONE
// business question, remembered per project), asks once before fetching when Sync is off ("Fetch the latest code for SHOP before researching?"), then starts the run
// in the background and returns at once: the run goes on whether or not the panel is open. One run per ticket (`ResearchRunner`). Pure over ports; no `vscode`.

import type { PoResearchPort } from '../../po/actions/types.js';
import type { AgentRunRecord } from '../../po/tracker/types.js';
import { applyRepoAnswer, applyRepoAnswers, resolveRepos, type KnownRepo, type RepoMemory } from './codeAccess.js';

/** What the page says when the person cancels the question research needs (the run does not start). */
export const RESEARCH_CANCELLED = 'Research cancelled. Run it again or skip it.';
import { ResearchRunner, textHash, type RunDeps, type RunStore } from './run.js';
import { definitionOfReady, type Overrule, type Readiness, type SkippedResearch } from './readiness.js';
import { factOf, researchSection } from './researchSection.js';
import type { Finding, PoTicketText, RunSnapshot } from './types.js';

export interface ResearchServiceDeps {
  /** The ticket's (or draft's) text as research reads it; undefined when it cannot be read. */
  textOf(key: string): Promise<PoTicketText | undefined>;
  /** The repositories J.O.B.S knows for a project (`jobs.routing.repos`, `jobs.repo`). */
  known(project: string): KnownRepo[];
  memory?: RepoMemory;
  /** The ONE business question when the repository is unknown; the answer is one of `options`, or undefined when dismissed. */
  ask(question: string, options: string[]): Promise<string | undefined>;
  /**
   * The same question, as the person sees it in the page: the repositories to tick (the likely ones ticked), several allowed. Absent: `ask`.
   * Undefined = cancelled (nothing is researched, and the page says so).
   */
  pickRepos?(o: { key: string; project: string; question: string; options: string[]; likely: string[] }): Promise<string[] | undefined>;
  /** "Fetch the latest code for SHOP before researching?" */
  confirm(question: string): Promise<boolean>;
  /** The Sync switch (S5b): true fetches without asking. Default false: ask once. */
  syncDefault?(): boolean;
  /** Everything a run needs that is not about the ticket. */
  base(): Omit<RunDeps, 'ticket' | 'repos' | 'sync' | 'store'>;
  store: RunStore;
  /** Called at the start of a run: re-reads what a source needs to know about access (the Confluence token), so `hasToken` is real. */
  refreshAccess?(): Promise<void>;
  /** What the person decided (overrules, skips), kept across a reload. Default: memory only. */
  decisions?: DecisionStore;
  /** The panel should be drawn again. */
  changed(): void;
  /** A run finished (any way): the autonomous acts that follow research (Link duplicates) hang here. */
  finished?(key: string, snapshot: RunSnapshot): void;
  now(): number;
}

export type Decisions = Record<string, { overrules: Overrule[]; skipped?: SkippedResearch }>;

export interface DecisionStore {
  load(): Decisions;
  save(all: Decisions): void;
}

export class MemoryDecisionStore implements DecisionStore {
  private all: Decisions = {};
  load(): Decisions {
    return JSON.parse(JSON.stringify(this.all)) as Decisions;
  }
  save(all: Decisions): void {
    this.all = JSON.parse(JSON.stringify(all)) as Decisions;
  }
}

/** A run's snapshot as read back from the store after a reload: a run that was still going when the window closed did not finish, so it says so. */
function restored(rec: { snapshot: RunSnapshot }): RunSnapshot {
  const s = rec.snapshot;
  if (s.status !== 'running' && s.status !== 'pending') return s;
  const { now: _gone, ...rest } = s;
  return { ...rest, status: 'stopped', partial: true, stoppedBecause: 'The window was closed while this ran, so it stopped. Run it again to finish.' };
}

export class PoResearchService implements PoResearchPort {
  readonly runner = new ResearchRunner();
  private readonly texts = new Map<string, PoTicketText>();
  private readonly decided: DecisionStore;

  constructor(private readonly d: ResearchServiceDeps) {
    this.decided = d.decisions ?? new MemoryDecisionStore();
  }

  private overrulesOf(key: string): Overrule[] {
    return this.decided.load()[key]?.overrules ?? [];
  }

  private skipOf(key: string): SkippedResearch | undefined {
    return this.decided.load()[key]?.skipped;
  }

  private decide(key: string, f: (cur: { overrules: Overrule[]; skipped?: SkippedResearch }) => { overrules: Overrule[]; skipped?: SkippedResearch }): void {
    const all = this.decided.load();
    all[key] = f(all[key] ?? { overrules: [] });
    this.decided.save(all);
  }

  /** The run's snapshot and the hash of the text it was made on: the live run, else what the store kept across a reload. */
  private recorded(key: string): { snapshot: RunSnapshot; hash: string } | undefined {
    const live = this.runner.get(key);
    if (live) return { snapshot: live.snapshot(), hash: live.hash };
    const rec = this.d.store.load(key);
    return rec ? { snapshot: restored(rec), hash: rec.textHash } : undefined;
  }

  async start(key: string, o: { silent?: boolean; fresh?: boolean } = {}): Promise<{ started: boolean; message: string; cancelled?: boolean }> {
    const live = this.runner.get(key);
    if (live && (live.snapshot().status === 'running' || live.snapshot().status === 'pending')) return { started: false, message: `${key} is already being researched.` };
    if (o.fresh) this.runner.forget(key);
    const text = await this.d.textOf(key);
    if (!text) return { started: false, message: `The text of ${key} could not be read, so nothing was researched.` };
    this.texts.set(key, text);
    try {
      await this.d.refreshAccess?.();
    } catch {
      // access is re-read best effort: a source that cannot be reached says so in words
    }
    const known = this.d.known(text.project);
    const res = await resolveRepos({ project: text.project, ticket: { key, title: text.title, description: `${text.what}\n${text.why}`, labels: [], ...(text.components ? { components: text.components } : {}) }, known, ...(this.d.memory ? { memory: this.d.memory } : {}) });
    let repos: KnownRepo[];
    if (res.kind === 'none') return { started: false, message: res.reason };
    if (res.kind === 'ask' && o.silent) return { started: false, message: 'Not started on its own: which product this changes needs your answer first.' };
    if (res.kind === 'ask' && this.d.pickRepos) {
      const answers = await this.d.pickRepos({ key, project: res.project, question: res.question, options: res.options.filter((o) => o !== 'both'), likely: res.likely ?? [] });
      if (!answers || answers.length === 0) return { started: false, cancelled: true, message: RESEARCH_CANCELLED };
      repos = applyRepoAnswers(res.project, answers, known, this.d.memory);
      if (repos.length === 0) return { started: false, message: `"${answers.join(', ')}" is not one of the products, so nothing was researched.` };
    } else if (res.kind === 'ask') {
      const answer = await this.d.ask(res.question, res.options);
      if (!answer) return { started: false, cancelled: true, message: RESEARCH_CANCELLED };
      repos = applyRepoAnswer(res.project, answer, known, this.d.memory);
      if (repos.length === 0) return { started: false, message: `"${answer}" is not one of the products, so nothing was researched.` };
    } else repos = res.repos;
    let sync = this.d.syncDefault?.() ?? false;
    if (!sync && !o.silent && repos.some((r) => r.checkout)) sync = await this.d.confirm(`Fetch the latest code for ${text.project} before researching?`);
    const run = this.runner.run({ ...this.d.base(), ticket: text, repos, sync, store: this.d.store });
    const plan = run.plan();
    run.onChange(() => this.d.changed());
    void run.start(o.fresh ? { fresh: true } : {}).then(
      (snap) => {
        this.d.changed();
        try {
          this.d.finished?.(key, snap);
        } catch {
          // an autonomous follow-up never breaks the run
        }
      },
      () => this.d.changed(),
    );
    this.d.changed();
    return { started: true, message: `Researching ${key} in ${plan.places.length} places. It uses ${plan.plannedModelCalls} model request (${plan.maxModelCalls} at most) and writes nothing to Jira. You can leave: it keeps working.` };
  }

  async answerNow(key: string): Promise<string> {
    const run = this.runner.get(key);
    if (!run || run.snapshot().status !== 'running') return `Nothing is being researched on ${key} right now.`;
    run.answerNow();
    this.d.changed();
    return `The agent will answer ${key} from what it has found so far, and say the answer is partial.`;
  }

  async stop(key: string): Promise<string> {
    const run = this.runner.get(key);
    if (!run || run.snapshot().status !== 'running') return `Nothing is being researched on ${key} right now.`;
    run.stop();
    this.d.changed();
    return `The research on ${key} will stop. What the fixed checks found is kept.`;
  }

  async readiness(key: string): Promise<Readiness> {
    const text = (await this.d.textOf(key)) ?? this.texts.get(key);
    if (!text) throw new Error(`The text of ${key} could not be read.`);
    const rec = this.recorded(key);
    const skipped = this.skipOf(key);
    return definitionOfReady({ text, ...(rec ? { run: { snapshot: rec.snapshot, current: rec.hash === textHash(text) } } : {}), overrules: this.overrulesOf(key), ...(skipped ? { skipped } : {}) });
  }

  section(key: string): string | undefined {
    const snap = this.recorded(key)?.snapshot;
    const skipped = this.skipOf(key);
    if (!snap && !skipped) return undefined;
    // A ticket already in Jira carries research's verdicts and proposals in this section (a draft takes them into its own fields)
    const inJira = /^[A-Z][A-Z0-9_]*-\d+$/.test(key);
    return researchSection({ findings: snap?.findings ?? [], overrules: this.overrulesOf(key), ...(skipped ? { skipped } : {}), ...(snap?.partial ? { partial: true } : {}), ...(inJira && snap?.edges?.length ? { edges: snap.edges } : {}), ...(inJira ? { fixes: true } : {}) });
  }

  summary(key: string): string | undefined {
    const snap = this.snapshot(key);
    if (!snap) return undefined;
    const dec = this.decisions(key);
    const head = `Research on ${key}: ${snap.status}${snap.partial ? ' (partial)' : ''}, ${snap.findings.length} finding${snap.findings.length === 1 ? '' : 's'}.`;
    const items = snap.findings.map((f) => `[${f.id}] ${f.severity}: ${f.title}${dec.overrules.some((o) => o.findingId === f.id) ? ' (overruled with a reason)' : ''}`);
    return [head, ...items, ...(dec.skipped ? [dec.skipped.reason.trim() ? `Research was skipped: ${dec.skipped.reason.trim()}` : 'Research was skipped.'] : [])].join(' ');
  }

  async overrule(key: string, findingId: string, reason: string, by: string, o: { before?(blocker: boolean): Promise<string | undefined> } = {}): Promise<{ ok: boolean; message: string; blocker: boolean }> {
    if (reason.trim().length < 3) return { ok: false, message: 'Write the reason first: an overruled finding needs one, and the developers see it.', blocker: false };
    const f = this.recorded(key)?.snapshot.findings.find((x) => x.id === findingId);
    if (!f) return { ok: false, message: `There is no finding ${findingId} on ${key}.`, blocker: false };
    // What must happen first (an overruled blocker tags Refine by Devs) happens BEFORE the overrule is kept: if it cannot, nothing is overruled.
    const problem = await o.before?.(f.severity === 'blocker');
    if (problem) return { ok: false, message: problem, blocker: f.severity === 'blocker' };
    this.decide(key, (cur) => ({ ...cur, overrules: [...cur.overrules.filter((x) => x.findingId !== findingId), { findingId, reason: reason.trim(), by, at: this.d.now(), severity: f.severity, title: f.title }] }));
    this.d.changed();
    return { ok: true, message: `Overruled: "${f.title}". Your reason is kept and the developers see it.`, blocker: f.severity === 'blocker' };
  }

  /** What research found, as plain lines a section proposal may read (never overruled findings; places to look, no excerpts). undefined when nothing was researched. */
  digest(key: string): string | undefined {
    const snap = this.recorded(key)?.snapshot;
    if (!snap || (snap.status !== 'done' && snap.status !== 'answered-now' && snap.status !== 'stopped' && snap.status !== 'budget-stopped')) return undefined;
    const over = new Set(this.overrulesOf(key).map((o) => o.findingId));
    const lines = snap.findings.filter((f) => !over.has(f.id)).map((f) => `- ${f.severity} ${f.kind}: ${factOf(f)}${f.confidence === 'inconclusive' ? ' (not settled)' : ''}. ${f.meaning.replace(/\s+/g, ' ').trim()}`);
    return `Research on ${key}${snap.partial ? ' (partial)' : ''}: ${lines.length === 0 ? 'nothing was found that needs attention.' : `\n${lines.join('\n')}`}`;
  }

  groups(keys: readonly string[]): { kind: string; severity: string; title: string; keys: string[]; findingIds: Record<string, string> }[] {
    const by = new Map<string, { kind: string; severity: string; title: string; keys: string[]; findingIds: Record<string, string> }>();
    for (const key of keys) {
      for (const f of this.recorded(key)?.snapshot.findings ?? []) {
        const id = `${f.kind}|${f.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
        const g = by.get(id) ?? { kind: f.kind, severity: f.severity, title: f.title, keys: [], findingIds: {} };
        if (!g.keys.includes(key)) {
          g.keys.push(key);
          g.findingIds[key] = f.id;
        }
        by.set(id, g);
      }
    }
    return [...by.values()].filter((g) => g.keys.length > 1).sort((a, b) => b.keys.length - a.keys.length);
  }

  finding(key: string, findingId: string): Finding | undefined {
    return this.recorded(key)?.snapshot.findings.find((f) => f.id === findingId);
  }

  hasOverruledBlocker(key: string): boolean {
    return this.overrulesOf(key).some((o) => o.severity === 'blocker' && o.reason.trim().length > 0);
  }

  /** A reason is optional; when given, the developers see it. */
  async skip(key: string, reason: string, by: string): Promise<string> {
    const why = reason.trim();
    this.decide(key, (cur) => ({ ...cur, skipped: { reason: why, by, at: this.d.now() } }));
    this.d.changed();
    return why ? `Research is skipped on ${key}, with your reason. The developers see it.` : `Research is skipped on ${key}.`;
  }

  /**
   * The draft took this run's own results (research applied them): the finished run stands for the new text, so it is not stale for what it wrote
   * itself. A change by anyone else afterwards still makes it stale.
   */
  async adopt(key: string): Promise<void> {
    const run = this.runner.get(key);
    const text = await this.d.textOf(key);
    if (!run || !text) return;
    const s = run.snapshot().status;
    if (s !== 'done' && s !== 'answered-now') return;
    this.texts.set(key, text);
    run.restamp(text);
    this.d.changed();
  }

  /** Test and rig seam: what the person decided so far. */
  decisions(key: string): { overrules: Overrule[]; skipped?: SkippedResearch } {
    const skipped = this.skipOf(key);
    return { overrules: this.overrulesOf(key), ...(skipped ? { skipped } : {}) };
  }

  /** The run of a ticket as the panel draws it: the live one, else the one kept across a reload. */
  snapshot(key: string): RunSnapshot | undefined {
    return this.recorded(key)?.snapshot;
  }

  /** Runs that are going, as the tracker's Running rows. */
  agentRuns(): AgentRunRecord[] {
    return this.runner.keys().flatMap((key): AgentRunRecord[] => {
      const s = this.runner.get(key)!.snapshot();
      if (s.status !== 'running') return [];
      return [{ id: `research:${key}`, key, role: 'researching', title: this.texts.get(key)?.title ?? key, status: 'running', startedAt: s.startedAt, updatedAt: this.d.now() }];
    });
  }
}
