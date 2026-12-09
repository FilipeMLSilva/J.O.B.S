// The read-only lookups the close safeguard needs and Dev mode owns (its branch scanner and its `gh` reads). The cockpit panel sets them once it has built them; until then
// the safeguard says it cannot check, and nothing is closed. A leaf module: no `vscode`, no cycle.

import type { BranchFact, PrFact } from './guard.js';

export const poLookups: {
  branches?(key: string): Promise<readonly BranchFact[]>;
  prs?(key: string): Promise<readonly PrFact[]>;
} = {};
