// Finish (B3): what the three PO autonomy switches that did nothing now DO, each with its own switch, each logged, none able to do what is never automated.
//   Exact matches        into an EMPTY Classification field of a confirmed draft: the ONE existing epic / label / component whose words are all in the ticket's text. Local to the draft, shown as
//                        applied, undone before Create (`person-undid-match`). Never creates an epic or a label, never replaces the person's own choice.
//   Settle               clears an open PO decision the person already settled in Jira directly, ONLY after a fresh read says so (a pick of epic / labels / components that the ticket now has;
//                        a change that Jira's description shows reverted). Never assumed: a read that fails, or a ticket that still differs, settles nothing.
//   Create when confirmed  creates a draft once EVERY decision on it is answered, the template is complete, What and Why are confirmed by the person and the Definition of Ready has no open blocker:
//                        through the registry action `createDraft` with origin `autonomy`, the ONE writer, the provenance marker. Never an Epic, never with a label or component that does not exist yet.
// The autonomy log is persisted (`AutonomyLog`, a JSON file) and read by the autonomy page. Pure over ports; no `vscode`.

import { createRefusal, type Readiness } from './readiness.js';
import { mayAutomate, runAutonomous, type AutonomousLogEntry, type AutonomyState, type PoSwitchId } from './poAutonomy.js';
import type { JsonFile } from './fileStore.js';

export interface LoggedAct extends AutonomousLogEntry {
  id: string;
  /** `done` once it ran; `undone` after the person took it back (Exact matches, before the write). */
  state: 'done' | 'undone';
}

/** The persisted log: newest last, capped. Every autonomous act is in it with its switch. */
export class AutonomyLog {
  constructor(
    private readonly file: Pick<JsonFile<LoggedAct[]>, 'read' | 'write'>,
    private readonly cap = 300,
  ) {}

  record(e: AutonomousLogEntry): LoggedAct {
    const list = this.file.read();
    const entry: LoggedAct = { ...e, id: `${e.at.toString(36)}-${list.length}`, state: 'done' };
    this.file.write([...list, entry].slice(-this.cap));
    return entry;
  }

  list(): LoggedAct[] {
    return this.file.read();
  }

  markUndone(id: string): LoggedAct | undefined {
    const list = this.file.read();
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) return undefined;
    list[i] = { ...list[i]!, state: 'undone' };
    this.file.write(list);
    return list[i];
  }
}

// ---- Exact matches -------------------------------------------------------------------------------------------------------------------------------------------------------------

const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** An existing name fits when every one of its words (at least one of four letters or more) is in the ticket's text. */
export function fits(name: string, text: ReadonlySet<string>): boolean {
  const w = words(name);
  return w.length > 0 && w.some((x) => x.length >= 4) && w.every((x) => text.has(x));
}

/** Exactly one fitting item or nothing: two that fit are not "exactly one". */
function only<T>(items: readonly T[], name: (t: T) => string, text: ReadonlySet<string>): T | undefined {
  const hit = items.filter((i) => fits(name(i), text));
  return hit.length === 1 ? hit[0] : undefined;
}

export interface MatchDraft {
  id: string;
  project: string;
  title: string;
  what: string;
  why: string;
  status: string;
  intentConfirmed: boolean;
  issueType?: string;
  classification: { epic?: { key: string }; labels: readonly string[]; components: readonly string[] };
}

export function exactMatchesFor(d: MatchDraft, lists: { epics: readonly { key: string; summary: string }[]; labels: readonly string[]; components: readonly string[] }): { epic?: { key: string; summary: string }; labels: string[]; components: string[] } {
  const text = new Set(words(`${d.title} ${d.what} ${d.why}`));
  const epic = d.classification.epic ? undefined : only(lists.epics, (e) => e.summary, text);
  const label = d.classification.labels.length > 0 ? undefined : only(lists.labels, (l) => l, text);
  const comp = d.classification.components.length > 0 ? undefined : only(lists.components, (c) => c, text);
  return { ...(epic ? { epic } : {}), labels: label ? [label] : [], components: comp ? [comp] : [] };
}

export interface ExactMatchDeps {
  state: AutonomyState;
  draft(id: string): MatchDraft | undefined;
  lists(project: string): Promise<{ epics: { key: string; summary: string }[]; labels: string[]; components: string[] }>;
  /** The model door of the draft store (`model-applied-match`). */
  apply(id: string, m: { epic?: { key: string; summary?: string }; labels: string[]; components: string[] }): void;
  log(e: AutonomousLogEntry): void;
  now(): number;
}

export async function applyExactMatches(d: ExactMatchDeps, id: string): Promise<{ applied: boolean; why?: string }> {
  const draft = d.draft(id);
  if (!draft || draft.status !== 'drafting') return { applied: false, why: 'The draft is not open.' };
  if (!draft.intentConfirmed) return { applied: false, why: 'What and Why are not confirmed yet.' };
  if (draft.issueType === 'Epic') return { applied: false, why: 'An epic is never classified by a switch.' };
  const permit = mayAutomate('exactMatches', d.state);
  if (!permit.ok) return { applied: false, why: permit.why };
  let lists;
  try {
    lists = await d.lists(draft.project);
  } catch {
    return { applied: false, why: 'The project lists could not be read.' };
  }
  const m = exactMatchesFor(draft, lists);
  if (!m.epic && m.labels.length === 0 && m.components.length === 0) return { applied: false, why: 'Nothing fits exactly.' };
  const bits = [m.epic ? `epic ${m.epic.key}` : '', m.labels.length ? `label ${m.labels[0]}` : '', m.components.length ? `component ${m.components[0]}` : ''].filter(Boolean).join(', ');
  const out = await runAutonomous('exactMatches', d.state, { key: id, what: `applied ${bits} (the only one that fits)`, undoable: true, now: d.now, log: d.log }, async () => d.apply(id, m));
  return out.ran ? { applied: true } : { applied: false, why: out.why };
}

// ---- Settle --------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface SettleDecision {
  id: string;
  key: string;
  kind: string;
}

export interface SettleDeps {
  state: AutonomyState;
  decisions(): SettleDecision[];
  /** A FRESH read of the ticket: its description, labels, components and epic. Throws when it cannot be read. */
  fresh(key: string): Promise<{ description: string; labels: string[]; components: string[]; epic?: string }>;
  /** The description before the change a `po-change` decision is about. */
  changeBefore(key: string, changeId: string): Promise<string | undefined>;
  resolve(id: string): boolean;
  log(e: AutonomousLogEntry): void;
  now(): number;
}

/** One sweep: every open decision whose answer the ticket now holds is resolved. Returns the keys settled. A read that fails settles nothing for that ticket. */
export async function settleSweep(d: SettleDeps): Promise<string[]> {
  if (!mayAutomate('settle', d.state).ok) return [];
  const settled: string[] = [];
  const fresh = new Map<string, Awaited<ReturnType<SettleDeps['fresh']>> | null>();
  for (const dec of d.decisions()) {
    const [kind, , rest] = [dec.kind, dec.id.split(':')[1], dec.id.split(':').slice(2).join(':')];
    if (kind !== 'po-classify' && kind !== 'po-change') continue;
    if (!fresh.has(dec.key)) {
      try {
        fresh.set(dec.key, await d.fresh(dec.key));
      } catch {
        fresh.set(dec.key, null);
      }
    }
    const t = fresh.get(dec.key);
    if (!t) continue; // never assumed: no fresh read, no settling
    let done = false;
    let what = '';
    if (kind === 'po-classify') {
      done = rest === 'epic' ? !!t.epic : rest === 'labels' ? t.labels.length > 0 : rest === 'components' ? t.components.length > 0 : false;
      what = `cleared "${rest}" for ${dec.key}: Jira now has it`;
    } else {
      const before = await d.changeBefore(dec.key, rest).catch(() => undefined);
      done = before !== undefined && t.description.trim() === before.trim();
      what = `cleared the change on ${dec.key}: the description in Jira is the earlier text again`;
    }
    if (!done) continue;
    const out = await runAutonomous('settle', d.state, { key: dec.key, what, now: d.now, log: d.log }, async () => d.resolve(dec.id));
    if (out.ran && out.result) settled.push(dec.key);
  }
  return settled;
}

// ---- Create when confirmed ---------------------------------------------------------------------------------------------------------------------------------------------

export interface CreateDraftView extends MatchDraft {
  /** Every section complete and the person confirmed the intent. */
  ready: boolean;
  batch: boolean;
  labels: readonly string[];
  components: readonly string[];
}

export interface CreateWhenDeps {
  state: AutonomyState;
  draft(id: string): CreateDraftView | undefined;
  openDecisions(id: string): number;
  readiness(id: string): Promise<Readiness>;
  lists(project: string): Promise<{ labels: string[]; components: string[] }>;
  /** The lifecycle labels (refine-by-devs ...) are J.O.B.S's own and exist by convention. */
  lifecycleLabels(): readonly string[];
  /** Runs the registry's `createDraft` with origin `autonomy` and the standing consent. */
  create(id: string): Promise<{ ok: boolean; message: string }>;
  log(e: AutonomousLogEntry): void;
  now(): number;
}

export async function createWhenConfirmed(d: CreateWhenDeps, id: string): Promise<{ created: boolean; why?: string }> {
  const permit = mayAutomate('createWhenConfirmed', d.state);
  if (!permit.ok) return { created: false, why: permit.why };
  const draft = d.draft(id);
  if (!draft || draft.status !== 'drafting') return { created: false, why: 'The draft is not open.' };
  if (draft.batch) return { created: false, why: 'A ticket of a batch is created from its batch, with your click.' };
  if (draft.issueType === 'Epic') return { created: false, why: 'An epic is never created by a switch.' };
  if (!draft.intentConfirmed || !draft.ready) return { created: false, why: 'The template is not complete and confirmed.' };
  if (d.openDecisions(id) > 0) return { created: false, why: 'A decision on this draft is still open.' };
  let ready: Readiness;
  try {
    ready = await d.readiness(id);
  } catch {
    return { created: false, why: 'What is open could not be checked.' };
  }
  const refusal = createRefusal(ready);
  if (refusal) return { created: false, why: refusal };
  // Never a new label or component: a new one is the person's to create.
  let lists;
  try {
    lists = await d.lists(draft.project);
  } catch {
    return { created: false, why: 'The project lists could not be read, so it cannot tell whether every label exists.' };
  }
  const life = new Set(d.lifecycleLabels().map((l) => l.toLowerCase()));
  const newLabel = draft.labels.find((l) => !life.has(l.toLowerCase()) && !lists.labels.some((x) => x.toLowerCase() === l.toLowerCase()));
  const newComp = draft.components.find((c) => !lists.components.some((x) => x.toLowerCase() === c.toLowerCase()));
  if (newLabel || newComp) return { created: false, why: `${newLabel ? `The label "${newLabel}"` : `The component "${newComp}"`} does not exist yet: creating one is always yours.` };
  let message = '';
  const out = await runAutonomous('createWhenConfirmed', d.state, { key: id, what: 'creating the ticket (every decision confirmed, no open blocker)', now: d.now, log: d.log }, async () => {
    const r = await d.create(id);
    message = r.message;
    return r.ok;
  });
  if (!out.ran) return { created: false, why: out.why };
  return out.result ? { created: true } : { created: false, why: message };
}

export const SWITCHES_THAT_ACT: readonly PoSwitchId[] = ['sync', 'researchFirst', 'exactMatches', 'linkDuplicates', 'settle', 'createWhenConfirmed'];
