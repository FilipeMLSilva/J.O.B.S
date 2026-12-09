// The research RUN. One run per ticket: the plain question it looks for, the five places in order (`next` / `reading` / `done` / `failed` + a
// one-line result + its citation), the growing evidence, the typed findings, and the model calls spent against the budget.
//   - Deterministic gathering first (the five sources), then ONE model call to synthesise (the count is stated before the run, `plan()`), then the verifier.
//   - Stoppable: `answerNow()` drafts from what is found so far (marked partial), `stop()` ends it and keeps what the fixed rules found. The PO can leave: the run
//     does not depend on any view.
//   - Resumable: after every place the record (blocks, reports, facts) is saved; a run started again for the SAME text skips the places already done. Text that
//     changed since is a different run (the research is stale).
//   - Budget: a per-run and a per-day cap (`budget/` limits); a run that would exceed one stops before the model call and says how far it got.
//   - One agent per ticket: a run sees only its ticket's text and its own blocks; `ResearchRunner` keeps one run per ticket key.
// The checkout / clone is temporary and removed in `finally`, whatever happens. No `vscode` import.

import { createHash } from 'node:crypto';
import type { CommandRunner } from '../../wizard/ports.js';
import type { BudgetLimitsPort } from '../ports.js';
import { gatherResearch, researchLine, summarize } from '../gather.js';
import type { ResearchBlock, ResearchSource } from '../sources.js';
import type { AcChecker } from './acChecker.js';
import { ResearchWorkspace, type KnownRepo } from './codeAccess.js';
import { finalizeFindings, verifyEdgeVerdicts } from './finalize.js';
import { disagreementHint } from './hint.js';
import { duplicateFindings, unknownTermFindings, untestableAcFindings } from './rules.js';
import { createCodebaseSource } from './sources/codebase.js';
import { createCodeHistorySource } from './sources/codeHistory.js';
import { createConfluenceSource } from './sources/confluenceSource.js';
import { createJiraRelatedSource } from './sources/jiraRelated.js';
import { createRepoDocsSource } from './sources/repoDocs.js';
import { DEFAULT_CAPS, emptyFacts, emptyReport, type ConfluenceAccess, type Facts, type ResearchEnv, type SourceCaps, type SourceReport } from './sourceKit.js';
import { MAX_MODEL_CALLS, PLANNED_MODEL_CALLS, buildPrompt, parseEdgeVerdicts, parseFindings, type RawEdgeVerdict, type ResearchModel } from './synthesis.js';
import { PLACES, PLACE_LABEL, type EdgeVerdict, type Finding, type PlaceId, type PoTicketText, type RunSnapshot, type SourceRow } from './types.js';
import { verifyEnvFor, type verifyFinding, type VerifyEnv } from './verifier.js';

export interface RunRecord {
  textHash: string;
  snapshot: RunSnapshot;
  blocks: Partial<Record<PlaceId, ResearchBlock[]>>;
  reports: Partial<Record<PlaceId, SourceReport>>;
  facts: Pick<Facts, 'commits' | 'similar' | 'pages' | 'superseded' | 'terms'>;
}

/** Where a run keeps its state so it can resume. Real: a JSON file in the extension's storage; tests: memory. */
export interface RunStore {
  load(ticket: string): RunRecord | undefined;
  save(ticket: string, record: RunRecord): void;
}

export class MemoryRunStore implements RunStore {
  readonly records = new Map<string, RunRecord>();
  load(ticket: string): RunRecord | undefined {
    const r = this.records.get(ticket);
    return r ? (JSON.parse(JSON.stringify(r)) as RunRecord) : undefined;
  }
  save(ticket: string, record: RunRecord): void {
    this.records.set(ticket, JSON.parse(JSON.stringify(record)) as RunRecord);
  }
}

export interface RunDeps {
  ticket: PoTicketText;
  /** The repository (or repositories) the ticket changes, already resolved (`codeAccess.resolveRepos`). */
  repos: readonly KnownRepo[];
  /** Fetch the latest code first (the Sync switch, or the person's yes). */
  sync: boolean;
  runner: CommandRunner;
  jira?: ResearchEnv['jira'];
  confluence?: ConfluenceAccess;
  model?: ResearchModel;
  acChecker?: AcChecker;
  /** The caps of `jobs.budget.*` (0 = no limit) and how many model requests today already used. */
  limits?: BudgetLimitsPort;
  usedToday?: () => number;
  /** Called once per model request made, so the day's counter moves. */
  onModelCall?: () => void;
  /** "Looking for: ..." (plain). Default: what the sources say about the ticket's title. */
  question?: string;
  caps?: Partial<SourceCaps>;
  store?: RunStore;
  now?: () => number;
  log?: (line: string) => void;
  /** Per-place timeout. Default 60 s. */
  placeTimeoutMs?: number;
  tmpdir?: () => string;
  pullRequests?: boolean;
  /** Test seam: replaces the source of a place (a slow or hanging one). */
  sourceFor?: (place: PlaceId, env: ResearchEnv) => ResearchSource | undefined;
  /** Test seam (mutation checks): replaces the citation verifier's world. Never set in production. */
  verifyEnv?: (env: ResearchEnv) => VerifyEnv;
  verify?: typeof verifyFinding;
}

export interface RunPlan {
  places: PlaceId[];
  plannedModelCalls: number;
  maxModelCalls: number;
  looking: string[];
}

export const textHash = (t: PoTicketText): string => createHash('sha1').update(JSON.stringify([t.key, t.title, t.what, t.why, t.accs, t.edgeCases])).digest('hex').slice(0, 16);

const SOURCE_BUDGET_CHARS = 30_000;
const PROMPT_BUDGET_CHARS = 26_000;

export class ResearchRun {
  private rows: SourceRow[] = PLACES.map((place) => ({ place, state: 'next', result: '', blocks: 0 }));
  private status: RunSnapshot['status'] = 'pending';
  private partial = false;
  private findings: Finding[] = [];
  /** The verdict per edge case (only when the model was asked). */
  private edges: EdgeVerdict[] | undefined;
  /** The answer's own verdicts; undefined while no answer was read. */
  private rawEdges: RawEdgeVerdict[] | undefined;
  private dropped = { unsupported: 0, stale: 0, reasons: [] as string[] };
  private stoppedBecause: string | undefined;
  private modelUsed = 0;
  private now: RunSnapshot['now'];
  private startedAt = 0;
  private finishedAt: number | undefined;
  private wantStop: 'answer-now' | 'stop' | undefined;
  private blocksByPlace: Partial<Record<PlaceId, ResearchBlock[]>> = {};
  private reports: Partial<Record<PlaceId, SourceReport>> = {};
  private facts: Facts = emptyFacts();
  private disagreement: string | undefined;
  /** Notes that belong to the run, not to a place (the code may be a little old). */
  private runNotes: string[] = [];
  private readonly listeners = new Set<(s: RunSnapshot) => void>();
  private running: Promise<RunSnapshot> | undefined;
  /** The hash of the text this run stands for (moved on by `restamp` when the draft took the run's own results). */
  hash: string;

  constructor(private readonly deps: RunDeps) {
    this.hash = textHash(deps.ticket);
  }

  /** The draft took this run's own results (its edge-case marks, the items it found): the run stands for that text too, so it is not stale for it. */
  restamp(text: PoTicketText): void {
    this.hash = textHash(text);
    this.persist();
  }

  /** What the run will do, said before it starts: the places, and how many model calls (one; a second only repairs an unreadable answer). */
  plan(): RunPlan {
    return { places: [...PLACES], plannedModelCalls: PLANNED_MODEL_CALLS, maxModelCalls: MAX_MODEL_CALLS, looking: this.looking() };
  }

  private looking(): string[] {
    return [this.deps.question ?? `what the code, its history, the docs, Confluence and Jira say about "${this.deps.ticket.title}"`];
  }

  onChange(fn: (s: RunSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  snapshot(): RunSnapshot {
    const evidence = this.rows
      .filter((r) => r.state === 'done' && r.citation)
      .map((r, i) => ({ n: i + 1, citation: r.citation!, text: r.result }));
    const all = this.allBlocks();
    const sum = summarize(all);
    const notes = [...this.runNotes, ...PLACES.flatMap((p) => this.reports[p]?.notes ?? [])];
    return {
      ticket: this.deps.ticket.key,
      status: this.status,
      partial: this.partial,
      looking: this.looking(),
      ...(this.now ? { now: this.now } : {}),
      rows: this.rows.map((r) => ({ ...r })),
      evidence,
      evidenceCount: evidence.length,
      findings: this.findings.map((f) => ({ ...f })),
      ...(this.edges ? { edges: this.edges.map((e) => ({ ...e })) } : {}),
      dropped: { unsupported: this.dropped.unsupported, stale: this.dropped.stale, reasons: [...this.dropped.reasons] },
      ...(this.disagreement ? { disagreement: this.disagreement } : {}),
      sourcesRead: all.map((b) => b.ref ?? b.title),
      sourcesLine: researchLine(sum).replace(/^Research: /, ''),
      notes,
      modelCalls: { planned: PLANNED_MODEL_CALLS, used: this.modelUsed },
      ...(this.stoppedBecause ? { stoppedBecause: this.stoppedBecause } : {}),
      startedAt: this.startedAt,
      ...(this.finishedAt !== undefined ? { finishedAt: this.finishedAt } : {}),
    };
  }

  private emit(): void {
    const s = this.snapshot();
    for (const l of this.listeners) {
      try {
        l(s);
      } catch {
        // a listener never breaks a run
      }
    }
  }

  private allBlocks(): ResearchBlock[] {
    return PLACES.flatMap((p) => this.blocksByPlace[p] ?? []);
  }

  /** Drafts an answer from what is found so far (marked partial). */
  answerNow(): void {
    if (this.status === 'running') this.wantStop ??= 'answer-now';
  }

  /** Ends the run and keeps what the fixed rules found. */
  stop(): void {
    if (this.status === 'running') this.wantStop = 'stop';
  }

  /** Runs to the end (or to Answer now / Stop). Calling it again while it runs returns the same promise. */
  start(o: { fresh?: boolean } = {}): Promise<RunSnapshot> {
    this.running ??= this.go(o.fresh === true);
    return this.running;
  }

  private persist(): void {
    const { commits, similar, pages, superseded, terms } = this.facts;
    this.deps.store?.save(this.deps.ticket.key, { textHash: this.hash, snapshot: this.snapshot(), blocks: this.blocksByPlace, reports: this.reports, facts: { commits, similar, pages, superseded, terms } });
  }

  private restore(): boolean {
    const rec = this.deps.store?.load(this.deps.ticket.key);
    if (!rec || rec.textHash !== this.hash) return false; // other text = another run: stale research is never reused
    for (const row of rec.snapshot.rows) {
      const mine = this.rows.find((r) => r.place === row.place);
      if (mine && (row.state === 'done' || row.state === 'failed')) Object.assign(mine, row);
    }
    this.blocksByPlace = rec.blocks;
    this.reports = rec.reports;
    this.facts = { ...emptyFacts(), ...rec.facts };
    return true;
  }

  private async go(fresh: boolean): Promise<RunSnapshot> {
    const d = this.deps;
    const now = d.now ?? Date.now;
    this.startedAt = now();
    const resumed = !fresh && this.restore();
    if (resumed && this.rows.every((r) => r.state === 'done' || r.state === 'failed')) {
      const rec = d.store!.load(d.ticket.key)!;
      if (rec.snapshot.status === 'done' || rec.snapshot.status === 'budget-stopped') {
        this.status = rec.snapshot.status;
        this.findings = rec.snapshot.findings;
        this.edges = rec.snapshot.edges;
        this.dropped = rec.snapshot.dropped;
        this.partial = rec.snapshot.partial;
        this.modelUsed = rec.snapshot.modelCalls.used;
        this.finishedAt = rec.snapshot.finishedAt;
        this.disagreement = rec.snapshot.disagreement;
        this.emit();
        return this.snapshot();
      }
    }
    this.status = 'running';
    this.emit();
    const workspace = new ResearchWorkspace({ runner: d.runner, ...(d.tmpdir ? { tmpdir: d.tmpdir } : {}), ...(d.log ? { log: d.log } : {}) });
    const env: ResearchEnv = {
      ticket: d.ticket,
      repos: [],
      ...(d.jira ? { jira: d.jira } : {}),
      ...(d.confluence ? { confluence: d.confluence } : {}),
      facts: this.facts,
      reports: this.reports,
      caps: { ...DEFAULT_CAPS, ...(d.caps ?? {}) },
    };
    try {
      const needsCode = this.rows.some((r) => r.state === 'next' && (r.place === 'code-history' || r.place === 'codebase' || r.place === 'repo-docs'));
      let repoProblem: string | undefined;
      if (needsCode) {
        for (const k of d.repos) {
          try {
            env.repos.push(await workspace.open(k, { refresh: d.sync }));
          } catch (err) {
            repoProblem = `${k.name} could not be opened: ${err instanceof Error ? err.message : String(err)}`;
            d.log?.(`[jobs-research] ${repoProblem}`);
          }
        }
        if (d.repos.length === 0) repoProblem = 'No repository is set up for this ticket.';
        const note = env.repos.find((r) => r.note)?.note;
        if (note && !this.runNotes.includes(note)) this.runNotes.push(note);
      }
      const ticket = { key: d.ticket.key, title: d.ticket.title, description: d.ticket.what };
      const n = PLACES.length;
      for (const [i, place] of PLACES.entries()) {
        const row = this.rows[i]!;
        if (row.state === 'done' || row.state === 'failed') continue;
        if (this.wantStop) break;
        row.state = 'reading';
        this.now = { place, k: i + 1, n };
        this.emit();
        const override = d.sourceFor?.(place, env);
        const src = override ?? this.sourceOf(place, env);
        if (!override && repoProblem && ['code-history', 'codebase', 'repo-docs'].includes(place) && env.repos.length === 0) {
          const r = (this.reports[place] = emptyReport());
          r.failed = true;
          r.oneLine = repoProblem;
          row.state = 'failed';
          row.result = repoProblem;
          row.blocks = 0;
          this.persist();
          this.emit();
          continue;
        }
        const got = await gatherResearch([src], ticket, { totalMaxChars: SOURCE_BUDGET_CHARS, perSourceMaxChars: SOURCE_BUDGET_CHARS, timeoutMs: d.placeTimeoutMs ?? 60_000 });
        this.blocksByPlace[place] = got.blocks;
        const report = this.reports[place] ?? emptyReport();
        this.reports[place] = report;
        const broke = got.summary.failed.length > 0 || got.summary.timedOut.length > 0;
        if (broke && !report.oneLine) report.oneLine = got.summary.timedOut.length > 0 ? `${PLACE_LABEL[place]} took too long and was stopped` : `${PLACE_LABEL[place]} could not be read`;
        row.state = report.failed || broke ? 'failed' : 'done';
        row.result = report.oneLine || 'nothing found';
        row.blocks = got.blocks.length;
        if (report.citation) row.citation = report.citation;
        else delete row.citation;
        this.disagreement = disagreementHint(this.allBlocks(), this.facts);
        this.persist();
        this.emit();
      }
      this.now = undefined;
      return await this.finish(env, now);
    } finally {
      this.now = undefined;
      const left = await workspace.closeAll();
      if (left.length > 0) d.log?.(`[jobs-research] could not remove: ${left.join('; ')}`);
      this.finishedAt ??= now();
      this.persist();
      this.emit();
    }
  }

  private sourceOf(place: PlaceId, env: ResearchEnv): ResearchSource {
    switch (place) {
      case 'code-history':
        return createCodeHistorySource(env, { pullRequests: this.deps.pullRequests !== false });
      case 'codebase':
        return createCodebaseSource(env);
      case 'repo-docs':
        return createRepoDocsSource(env);
      case 'confluence':
        return createConfluenceSource(env);
      case 'jira-related':
        return createJiraRelatedSource(env);
    }
  }

  private async finish(env: ResearchEnv, now: () => number): Promise<RunSnapshot> {
    const d = this.deps;
    const wanted = this.wantStop;
    // A place that is simply not connected (Confluence with no token) is said in the notes and the row, but is not a read that failed: the run is complete on what can be reached.
    this.partial = wanted !== undefined || this.rows.some((r) => r.state === 'next' || (r.state === 'failed' && !(r.place === 'confluence' && /^Set Confluence token/.test(r.result))));
    // Fixed rules first: they need no model.
    const venv = d.verifyEnv ? d.verifyEnv(env) : verifyEnvFor(env);
    const rule: Finding[] = [];
    const ac = await untestableAcFindings(d.ticket, d.acChecker);
    rule.push(...ac.findings);
    if (ac.note) (this.reports['jira-related'] ??= emptyReport()).notes.push(ac.note);
    const dup = duplicateFindings(d.ticket, this.facts.similar);
    rule.push(...dup.findings);
    for (const c of dup.considered) d.log?.(`[jobs-research] considered: ${c}`);
    if (env.repos.length > 0 || env.confluence) {
      const readable = !!env.confluence && env.confluence.hasToken() && this.rows.find((r) => r.place === 'confluence')?.state !== 'failed';
      if (env.repos.length > 0) rule.push(...(await unknownTermFindings(d.ticket, venv.absent, readable)));
    }
    let raw: ReturnType<typeof parseFindings> = [];
    if (wanted === 'stop') {
      this.status = 'stopped';
      this.stoppedBecause = 'Stopped. What the fixed checks found is kept; nothing was sent to the model.';
    } else {
      const refusal = this.budgetRefusal();
      if (refusal) {
        this.status = 'budget-stopped';
        this.stoppedBecause = refusal;
      } else if (!d.model) {
        this.status = 'done';
        this.partial = true;
        this.stoppedBecause = 'No model was available, so only the fixed checks ran.';
      } else {
        raw = await this.synthesise(d.model, rule.map((f) => f.title));
        this.status = wanted === 'answer-now' ? 'answered-now' : 'done';
        if (raw === undefined) {
          raw = [];
          this.partial = true;
          this.stoppedBecause ??= 'The model answered in a form that could not be read, so only the fixed checks are shown.';
        }
      }
    }
    const fin = await finalizeFindings({ rule, raw: raw ?? [], facts: this.facts, venv, ...(d.verify ? { verify: d.verify } : {}) });
    this.findings = fin.findings;
    // The edge cases are judged only on a model answer (a stopped run, or no model, says nothing about them)
    if (this.rawEdges && (this.status === 'done' || this.status === 'answered-now') && d.ticket.edgeCases.length) this.edges = await verifyEdgeVerdicts(d.ticket.edgeCases, this.rawEdges, venv, d.verify);
    this.dropped = { unsupported: fin.unsupported, stale: fin.stale, reasons: fin.reasons };
    for (const r of fin.reasons) d.log?.(`[jobs-research] ${r}`);
    if (this.findings.some((f) => f.kind === 'sources-disagree')) this.disagreement = 'Sources disagree. A Flag is raised for you.';
    this.finishedAt = now();
    return this.snapshot();
  }

  private budgetRefusal(): string | undefined {
    const lim = this.deps.limits;
    if (!lim) return undefined;
    const used = this.deps.usedToday?.() ?? 0;
    const done = `${this.rows.filter((r) => r.state === 'done').length} of ${PLACES.length} places were read`;
    if (lim.maxModelRequestsPerRun > 0 && PLANNED_MODEL_CALLS > lim.maxModelRequestsPerRun) return `Stopped before asking the model: the cap of ${lim.maxModelRequestsPerRun} model requests per run is lower than the ${PLANNED_MODEL_CALLS} this needs (${done}). Only the fixed checks are shown.`;
    if (lim.maxModelRequestsPerDay > 0 && used + PLANNED_MODEL_CALLS > lim.maxModelRequestsPerDay) return `Stopped before asking the model: today's cap of ${lim.maxModelRequestsPerDay} model requests is used (${used}). ${done}. Only the fixed checks are shown.`;
    return undefined;
  }

  /** One model call; a second only when the first answer cannot be read. `undefined` when no answer could be read. */
  private async synthesise(model: ResearchModel, ruleTitles: string[]): Promise<ReturnType<typeof parseFindings>> {
    const d = this.deps;
    const prompt = buildPrompt(d.ticket, this.allBlocks(), ruleTitles);
    const sized = prompt.length > PROMPT_BUDGET_CHARS + 6000 ? buildPrompt(d.ticket, trim(this.allBlocks()), ruleTitles) : prompt;
    let text = sized;
    for (let attempt = 1; attempt <= MAX_MODEL_CALLS; attempt++) {
      const lim = d.limits;
      if (attempt > 1 && lim && lim.maxModelRequestsPerRun > 0 && this.modelUsed >= lim.maxModelRequestsPerRun) {
        this.stoppedBecause = `The model answer could not be read and the cap of ${lim.maxModelRequestsPerRun} model requests per run is reached, so only the fixed checks are shown.`;
        return undefined;
      }
      if (d.model?.hasSecret && (await d.model.hasSecret(text))) {
        this.stoppedBecause = 'The text to send held a secret-shaped value, so nothing was sent to the model.';
        return undefined;
      }
      this.modelUsed++;
      d.onModelCall?.();
      this.emit();
      let answer: string;
      try {
        answer = await model.ask(text);
      } catch (err) {
        this.stoppedBecause = `The model could not answer (${err instanceof Error ? err.message : String(err)}), so only the fixed checks are shown.`;
        return undefined;
      }
      const parsed = parseFindings(answer);
      if (parsed) {
        this.rawEdges = parseEdgeVerdicts(answer);
        return parsed;
      }
      text = `${sized}\n\nYour last answer could not be read. Reply with the JSON object only, nothing before or after it.`;
    }
    return undefined;
  }
}

function trim(blocks: ResearchBlock[]): ResearchBlock[] {
  let left = PROMPT_BUDGET_CHARS;
  const out: ResearchBlock[] = [];
  for (const b of blocks) {
    if (left <= 0) break;
    const text = b.text.length > left ? b.text.slice(0, left) : b.text;
    left -= text.length;
    out.push(text === b.text ? b : { ...b, text, flags: b.flags.includes('truncated') ? b.flags : [...b.flags, 'truncated'] });
  }
  return out;
}

/** One agent per ticket: a runner keeps the run of each ticket key apart, so nothing crosses between tickets. */
export class ResearchRunner {
  private readonly runs = new Map<string, ResearchRun>();

  /** The run of this ticket; a finished run for the same text is returned as is, new text makes a new run. */
  run(deps: RunDeps): ResearchRun {
    const have = this.runs.get(deps.ticket.key);
    const hash = textHash(deps.ticket);
    if (have && have.hash === hash && have.snapshot().status !== 'failed') return have;
    const next = new ResearchRun(deps);
    this.runs.set(deps.ticket.key, next);
    return next;
  }

  get(key: string): ResearchRun | undefined {
    return this.runs.get(key);
  }

  /** Drops a finished run so the next `run()` makes a new one (Run again). */
  forget(key: string): void {
    this.runs.delete(key);
  }

  keys(): string[] {
    return [...this.runs.keys()];
  }
}

