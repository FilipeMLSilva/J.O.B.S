// The PO page's Progress tab. The ONE component (`renderProgress`, cockpit/focus.ts) drawn from the PO record: a Research chip (the places of the
// run's snapshot) and a Refinement chip (the phases J.O.B.S noted, `PoStatePort.refinePhases`). A chip shows only when the ticket has run it. Pure: no `vscode`.

import type { PhaseStatus } from '../../cockpit/ledger.js';
import { renderProgress, type ProgressChip, type ProgressRow, type ProgressView } from '../../cockpit/focus.js';
import { REFINE_PHASES, type RefinePhase } from '../actions/types.js';
import type { PoDetail, ResearchPlace } from './types.js';

// The five dot states of the shared component (ruling 5): grey queued, blue running, green done, red failed, amber sent back.
const TONE: Readonly<Record<PhaseStatus, ProgressRow['tone']>> = { queued: 'grey', running: 'blue', done: 'green', failed: 'red', 'sent-back': 'yellow', redone: 'grey' };
const PILL: Readonly<Record<PhaseStatus, string>> = { queued: 'Queued', running: 'Running', done: 'Done', failed: 'Failed', 'sent-back': 'Sent back', redone: 'Redone' };

interface Row {
  label: string;
  status: PhaseStatus;
  detail: string;
}

const PLACE_STATUS: Readonly<Record<ResearchPlace['state'], PhaseStatus>> = { done: 'done', now: 'running', next: 'queued', failed: 'failed' };

const researchRows = (d: PoDetail): Row[] => (d.research?.places ?? []).map((p) => ({ label: p.label, status: PLACE_STATUS[p.state], detail: p.detail }));

/** A refinement that never reported has no chip; one that did lists all five phases, the ones not reached yet queued. */
const refineRows = (d: PoDetail): Row[] =>
  d.refinement?.length ? REFINE_PHASES.map((p) => { const n = d.refinement!.find((x: RefinePhase) => x.id === p.id); return { label: p.label, status: n ? n.status : 'queued', detail: n?.detail ?? '' }; }) : [];

export const PO_CHIPS = [
  { id: 'research', label: 'Research', rows: researchRows },
  { id: 'refinement', label: 'Refinement', rows: refineRows },
] as const;

const doneOf = (rows: readonly Row[]): number => rows.filter((r) => r.status === 'done').length;

/** The view of the ticket's record, or undefined when it has no rows (then there is no tab). */
export function poProgressOf(d: PoDetail, selected?: string): ProgressView | undefined {
  const chips = PO_CHIPS.map((c) => ({ ...c, list: c.rows(d) })).filter((c) => c.list.length > 0);
  if (!chips.length) return undefined;
  const live = (c: { list: Row[] }): boolean => c.list.some((r) => r.status === 'running');
  const chosen = chips.find((c) => c.id === selected) ?? chips.find(live) ?? chips[chips.length - 1]!;
  const steps: ProgressChip[] = chips.map((c) => ({
    id: c.id,
    label: c.label,
    count: `${doneOf(c.list)}/${c.list.length}`,
    selected: c.id === chosen.id,
    current: live(c),
    tone: c.list.some((r) => r.status === 'failed') ? 'red' : live(c) ? 'blue' : 'grey',
  }));
  const phases: ProgressRow[] = chosen.list.map((r) => ({ label: r.label, status: r.status, pill: PILL[r.status], detail: r.detail, tone: TONE[r.status] }));
  // the trail is the refinement's moves, the same chips the Dev cockpit draws: red a move back, blue the last one while a phase runs, green otherwise
  const moves = d.refinement?.length ? d.refinementTrail ?? [] : [];
  const refining = (d.refinement ?? []).some((r) => r.status === 'running');
  const trail = moves.map((m, n) => ({ label: `${m.from} to ${m.to}`, tone: (m.back ? 'red' : n === moves.length - 1 && refining ? 'blue' : 'green') as ProgressRow['tone'] }));
  return { trail, steps, selected: chosen.id, phases };
}

/** The tab's body. The shared chips post `pstep`, the Dev cockpit's act; here the PO surface answers its own `po-pstep`. */
export const renderPoProgress = (p: ProgressView): string => renderProgress(p).replaceAll('data-act="pstep"', 'data-act="po-pstep"');
