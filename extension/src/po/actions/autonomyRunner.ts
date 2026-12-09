// Finish (B3): the PO autonomy switches wired to the real stores and the registry. `vscode`-free; register.ts hands it the ports. It listens to two events and nothing else:
//   a draft changed  -> Exact matches, then Create when confirmed (each only with its own switch on, each logged);
//   the tracker was read -> Settle.
// Create when confirmed goes through the registry's `createDraft` with origin `autonomy` and a standing consent for exactly the text the registry would ask: the registry refuses every other
// action with that origin, and the ONE writer refuses every op but a link and a create with that consent (registry.ts, jiraWriter.ts, tested per never-automated item).

import { applyExactMatches, createWhenConfirmed, settleSweep, type AutonomyLog, type CreateDraftView, type MatchDraft } from '../../research/po/autonomyActs.js';
import { type AutonomousLogEntry, type AutonomyState } from '../../research/po/poAutonomy.js';
import type { Readiness } from '../../research/po/readiness.js';
import { fingerprint, readyToCreate, type TicketDraft } from '../create/model.js';
import type { ModelEvent, PersonEvent } from '../create/store.js';
import type { DecisionInput } from '../../queue/states.js';
import { consentFor } from './registry.js';
import type { PoCall, PoResult } from './types.js';

export interface AutonomyRunnerDeps {
  state: AutonomyState;
  log: AutonomyLog;
  drafts: { all(): TicketDraft[]; get(id: string): TicketDraft | undefined; applyModel(id: string, e: ModelEvent): TicketDraft; applyPerson(id: string, e: PersonEvent): TicketDraft };
  lists(project: string): Promise<{ epics: { key: string; summary: string }[]; labels: string[]; components: string[] }>;
  decisions: { open(key?: string): DecisionInput[]; resolve(id: string): boolean };
  readiness(id: string): Promise<Readiness>;
  registry: { invoke(id: string, raw: unknown, call: PoCall): Promise<PoResult>; confirmationFor(id: string, raw: unknown): { ok: true; text: string } | { ok: false; message: string } };
  fresh(key: string): Promise<{ description: string; labels: string[]; components: string[]; epic?: string }>;
  changeBefore(key: string, changeId: string): Promise<string | undefined>;
  lifecycleLabels(): readonly string[];
  now(): number;
  trace?(line: string): void;
  /** The panel should be drawn again (an applied match, a created ticket). */
  changed?(): void;
}

const asMatch = (d: TicketDraft): MatchDraft => ({ id: d.id, project: d.project, title: d.title, what: d.what, why: d.why, status: d.status, intentConfirmed: d.intentConfirmed, ...(d.issueType ? { issueType: d.issueType } : {}), classification: { ...(d.classification.epic ? { epic: { key: d.classification.epic.key } } : {}), labels: d.classification.labels, components: d.classification.components } });

export class AutonomyRunner {
  private readonly busy = new Set<string>();
  /** A draft is tried again only when its text or its classification changed since the last try: a refused Create is not retried in a loop. */
  private readonly tried = new Map<string, string>();

  constructor(private readonly d: AutonomyRunnerDeps) {}

  private logIt = (e: AutonomousLogEntry): void => {
    this.d.log.record(e);
    this.d.trace?.(`[jobs-po-autonomy] ${e.switch} ${e.key}: ${e.what}`);
  };

  /** A draft changed (or research moved): the two switches that act on drafts. */
  async onDraftChange(): Promise<void> {
    for (const draft of this.d.drafts.all()) {
      if (draft.status !== 'drafting' || draft.batch || this.busy.has(draft.id)) continue;
      const print = `${fingerprint(draft)}|${JSON.stringify(draft.classification)}`;
      if (this.tried.get(draft.id) === print) continue;
      this.busy.add(draft.id);
      try {
        const m = await applyExactMatches({ state: this.d.state, draft: (id) => (this.d.drafts.get(id) ? asMatch(this.d.drafts.get(id)!) : undefined), lists: (p) => this.d.lists(p), apply: (id, mm) => void this.d.drafts.applyModel(id, { type: 'model-applied-match', ...(mm.epic ? { epic: mm.epic } : {}), labels: mm.labels, components: mm.components }), log: this.logIt, now: () => this.d.now() }, draft.id);
        if (m.applied) this.d.changed?.();
        const now = this.d.drafts.get(draft.id) ?? draft;
        this.tried.set(draft.id, `${fingerprint(now)}|${JSON.stringify(now.classification)}`);
        const c = await createWhenConfirmed(
          {
            state: this.d.state,
            draft: (id): CreateDraftView | undefined => {
              const x = this.d.drafts.get(id);
              return x ? { ...asMatch(x), ready: readyToCreate(x), batch: !!x.batch, labels: x.classification.labels, components: x.classification.components } : undefined;
            },
            openDecisions: (id) => this.d.decisions.open(id).length,
            readiness: (id) => this.d.readiness(id),
            lists: (p) => this.d.lists(p),
            lifecycleLabels: () => this.d.lifecycleLabels(),
            create: async (id) => {
              const asked = this.d.registry.confirmationFor('createDraft', { draftId: id });
              if (!asked.ok) return { ok: false, message: asked.message };
              const r = await this.d.registry.invoke('createDraft', { draftId: id }, { origin: 'autonomy', consent: consentFor('autonomy', asked.text) });
              return { ok: r.ok, message: r.message };
            },
            log: this.logIt,
            now: () => this.d.now(),
          },
          draft.id,
        );
        if (c.created) this.d.changed?.();
      } catch (err) {
        this.d.trace?.(`[jobs-po-autonomy] ${draft.id}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.busy.delete(draft.id);
      }
    }
  }

  /** The tracker was read: Settle. */
  async onTrackerRead(): Promise<string[]> {
    return settleSweep({ state: this.d.state, decisions: () => this.d.decisions.open().map((x) => ({ id: x.id, key: x.key, kind: x.kind ?? '' })), fresh: (k) => this.d.fresh(k), changeBefore: (k, c) => this.d.changeBefore(k, c), resolve: (id) => this.d.decisions.resolve(id), log: this.logIt, now: () => this.d.now() });
  }

  /** Undo of an applied match, before the write: the draft's own undo, then the log says so. Refused once the ticket is created. */
  undo(logId: string): { ok: boolean; message: string } {
    const entry = this.d.log.list().find((x) => x.id === logId);
    if (!entry) return { ok: false, message: 'That act is not in the log.' };
    if (!entry.undoable || entry.state === 'undone') return { ok: false, message: entry.state === 'undone' ? 'It was already undone.' : 'That act cannot be undone from here.' };
    const draft = this.d.drafts.get(entry.key);
    if (!draft || draft.status !== 'drafting') return { ok: false, message: 'The draft is not open any more: the ticket was written, so it cannot be undone here. Change it in Jira.' };
    this.d.drafts.applyPerson(entry.key, { type: 'person-undid-match' });
    this.d.log.markUndone(logId);
    return { ok: true, message: `Undone: ${entry.what}.` };
  }
}
