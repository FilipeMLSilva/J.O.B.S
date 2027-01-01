// The Mechanism screen's Dev-mode pipeline steps are DERIVED from `devagent/pipeline/steps.ts` (`STEP_DEFS`), the one source of truth for the steps of a Dev run,
// not kept by hand here. The pipeline, the Progress chips and this screen therefore change together: a step added to `STEP_DEFS` (a Review step between Checks and Documentation,
// say) appears here by itself, in its place, with the label the pipeline gives it. What the engine says about a step (its role and its note) is kept when it says anything; a step it
// does not describe yet is shown with a plain "not described yet" note, never dropped. The stages that are not pipeline steps (refine, viewers, notifications) follow, as they were.
// Pure. `vscode`-free.

import { STEP_DEFS } from '../devagent/pipeline/steps.js';

export interface DevStage {
  id: string;
  label: string;
  role: string | null;
  note: string;
}

export const UNDESCRIBED_STEP_NOTE = 'This step is part of the pipeline. Its description has not been written yet.';

/** What a step does, for those the engine says nothing about. */
const SAYS: Readonly<Record<string, string>> = {
  'self-review': 'The plan model reads the finished change against the plan and the acceptance criteria, as a reviewer would. What is wrong goes back to Development before anything is pushed.',
};

/** The Dev-mode stage list: the pipeline's steps (from STEP_DEFS, in order) with the engine's role and note, then every other stage as it was. */
export function reconcileDevStages<T extends DevStage>(stages: readonly T[]): (T | DevStage)[] {
  const byId = new Map(stages.map((s) => [s.id, s]));
  const pipeline = new Set<string>(STEP_DEFS.map((d) => d.id));
  const steps: (T | DevStage)[] = STEP_DEFS.map((d) => {
    const known = byId.get(d.id);
    return known ? { ...known, label: d.label } : { id: d.id, label: d.label, role: null, note: SAYS[d.id] ?? UNDESCRIBED_STEP_NOTE };
  });
  return [...steps, ...stages.filter((s) => !pipeline.has(s.id))];
}

/** The ids of the Dev pipeline, in order (the test's one reference). */
export const devStepIds = (): string[] => STEP_DEFS.map((d) => d.id);
