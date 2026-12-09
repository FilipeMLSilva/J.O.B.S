// J.O.B.S's own PO state (decisions, changes the person kept, gap answers), over a memento so it
// survives a restart. `vscode`-free. Local to PO mode: nothing here is Dev state.

import type { Memento } from '../../chats/switch.js';
import type { DecisionInput } from '../../queue/states.js';
import { REFINE_PHASES, type GapAnswerKind, type PoDecision, type PoStatePort, type RefineMove, type RefinePhase, type RefinePhaseId } from './types.js';

export const PO_STATE_KEY = 'jobs.po.state.v1';

interface Stored {
  decisions: Record<string, PoDecision[]>;
  kept: Record<string, string[]>;
  gaps: Record<string, { kind: GapAnswerKind; text?: string; items?: string[] }>;
  open: DecisionInput[];
  acked: Record<string, number>;
  activity: Record<string, { text: string; at: number }[]>;
  refine: Record<string, RefinePhase[]>;
  trail: Record<string, RefineMove[]>;
  /** Leave it: when, and the reasons it was waiting for then. */
  left: Record<string, { at: number; kinds: string[] }>;
}

const empty = (): Stored => ({ decisions: {}, kept: {}, gaps: {}, open: [], acked: {}, activity: {}, refine: {}, trail: {}, left: {} });

export class PoLocalState implements PoStatePort {
  constructor(
    private readonly memento: Memento,
    private readonly now: () => number = Date.now,
  ) {}

  private read(): Stored {
    const raw = this.memento.get<Partial<Stored>>(PO_STATE_KEY);
    return { ...empty(), ...(raw && typeof raw === 'object' ? raw : {}) };
  }

  private save(s: Stored): void {
    void this.memento.update(PO_STATE_KEY, s);
  }

  addDecision(key: string, text: string, from: PoDecision['from']): PoDecision {
    const s = this.read();
    const list = s.decisions[key] ?? [];
    const d: PoDecision = { id: `D${list.length + 1}`, key, text, at: this.now(), from };
    s.decisions[key] = [...list, d];
    this.save(s);
    return d;
  }

  decisions(key: string): PoDecision[] {
    return [...(this.read().decisions[key] ?? [])];
  }

  keepChange(key: string, changeId: string): void {
    const s = this.read();
    const list = s.kept[key] ?? [];
    if (!list.includes(changeId)) s.kept[key] = [...list, changeId];
    this.save(s);
  }

  changeKept(key: string, changeId: string): boolean {
    return (this.read().kept[key] ?? []).includes(changeId);
  }

  answerGap(draftId: string, gapId: string, kind: GapAnswerKind, text?: string, items?: readonly string[]): void {
    const s = this.read();
    s.gaps[`${draftId}|${gapId}`] = { kind, ...(text !== undefined ? { text } : {}), ...(items ? { items: [...items] } : {}) };
    this.save(s);
  }

  gapAnswer(draftId: string, gapId: string): { kind: GapAnswerKind; text?: string; items?: string[] } | undefined {
    return this.read().gaps[`${draftId}|${gapId}`];
  }

  openDecision(d: DecisionInput): void {
    const s = this.read();
    s.open = [...s.open.filter((x) => x.id !== d.id), d];
    this.save(s);
  }

  openDecisions(key?: string): DecisionInput[] {
    const all = this.read().open;
    return key ? all.filter((d) => d.key === key) : [...all];
  }

  resolveDecision(id: string): boolean {
    const s = this.read();
    const had = s.open.some((d) => d.id === id);
    if (had) {
      s.open = s.open.filter((d) => d.id !== id);
      this.save(s);
    }
    return had;
  }

  acknowledge(key: string, reaction: 'up' | 'down'): void {
    const s = this.read();
    s.acked[key] = this.now();
    s.activity[key] = [...(s.activity[key] ?? []), { text: `You ${reaction === 'up' ? 'agreed (thumbs up)' : 'disagreed (thumbs down)'}`, at: this.now() }].slice(-20);
    this.save(s);
  }

  acknowledgedAt(key: string): number | undefined {
    return this.read().acked[key];
  }

  leave(key: string, kinds: readonly string[]): void {
    const s = this.read();
    const at = this.now();
    s.left = { ...s.left, [key]: { at, kinds: [...new Set(kinds)] } };
    // what was waiting (comments, questions, a move back) no longer needs the person, exactly as a thumb does
    s.acked[key] = at;
    s.activity[key] = [...(s.activity[key] ?? []), { text: 'You left it as it is (Leave it)', at }].slice(-20);
    this.save(s);
  }

  unleave(key: string): boolean {
    const s = this.read();
    if (!s.left?.[key]) return false;
    const { [key]: _gone, ...rest } = s.left;
    s.left = rest;
    s.activity[key] = [...(s.activity[key] ?? []), { text: 'You brought it back to Needs you', at: this.now() }].slice(-20);
    this.save(s);
    return true;
  }

  leftOf(key: string): { at: number; kinds: string[] } | undefined {
    return this.read().left?.[key];
  }

  recordActivity(key: string, text: string): void {
    const s = this.read();
    s.activity[key] = [...(s.activity[key] ?? []), { text, at: this.now() }].slice(-20);
    this.save(s);
  }

  activity(key: string, limit = 5): { text: string; at: number }[] {
    return (this.read().activity[key] ?? []).slice(-limit);
  }

  noteRefinePhase(key: string, id: RefinePhaseId, status: RefinePhase['status'], detail?: string): void {
    const s = this.read();
    const at = this.now();
    // a fresh read is a fresh refinement: the rows and the trail of the last one go (a second run must not keep the old edge/ACC rows)
    if (id === 'read' && status === 'running') {
      s.refine[key] = [];
      s.trail[key] = [];
    }
    const prev = (s.refine[key] ?? []).at(-1);
    s.refine[key] = [...(s.refine[key] ?? []).filter((p) => p.id !== id), { id, status, ...(detail ? { detail } : {}), at }];
    if (prev && prev.id !== id) {
      const order = REFINE_PHASES.map((p) => p.id as string);
      const label = (x: string): string => REFINE_PHASES.find((p) => p.id === x)?.label ?? x;
      s.trail[key] = [...(s.trail[key] ?? []), { from: label(prev.id), to: label(id), back: order.indexOf(id) < order.indexOf(prev.id), at }].slice(-60);
    }
    if (status !== 'running') {
      const label = REFINE_PHASES.find((p) => p.id === id)?.label ?? id;
      s.activity[key] = [...(s.activity[key] ?? []), { text: `Refinement: ${label} ${status}${detail ? ` (${detail})` : ''}`, at }].slice(-20);
    }
    this.save(s);
  }

  refinePhases(key: string): RefinePhase[] {
    return [...(this.read().refine[key] ?? [])];
  }

  refineTrail(key: string): RefineMove[] {
    return [...(this.read().trail[key] ?? [])];
  }
}
