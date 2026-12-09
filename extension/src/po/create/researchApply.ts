// What a finished research run puts into a
// DRAFT by itself. Each edge case gets research's verdict (Settled only on checked evidence, else Inconclusive, with why and the place to look); the edge
// cases and the acceptance criteria research found missing are added. Never the intent (What, Why). The other findings are not written into the draft's
// fields: they go into the description's PO Research part (researchSection.ts), which the Create view shows. Pure; no `vscode`.

import type { RunSnapshot } from '../../research/po/types.js';
import type { ModelEvent } from './store.js';
import type { TicketDraft } from './model.js';

type Applied = Extract<ModelEvent, { type: 'model-research-applied' }>;

/** The event that applies a finished run to a draft, or undefined when there is nothing to apply (or the draft is not one to change). */
export function researchApplied(d: TicketDraft | undefined, snap: RunSnapshot, overruled: (findingId: string) => boolean = () => false): Applied | undefined {
  if (!d || d.status !== 'drafting' || (snap.status !== 'done' && snap.status !== 'answered-now')) return undefined;
  const marks = (snap.edges ?? []).map((e) => ({ index: e.n - 1, text: e.text, state: e.state, why: e.place ? `${e.why} (see ${e.place})` : e.why }));
  const kept = snap.findings.filter((f) => f.fix && !overruled(f.id));
  const addEdges = kept.filter((f) => f.fix!.field === 'edgeCase').map((f) => ({ text: f.fix!.text, state: f.confidence, why: f.title }));
  const addAccs = kept.filter((f) => f.fix!.field === 'acc').map((f) => f.fix!.text);
  if (marks.length === 0 && addEdges.length === 0 && addAccs.length === 0) return undefined;
  return { type: 'model-research-applied', marks, addEdges, addAccs };
}
