//

import { estimateTokens } from '../budget/creditTable.js';

/** min(the model's input limit, the setting); a missing, zero or invalid limit is ignored, and 0 for the setting means the model's limit alone. `undefined` = no cap. */
export function resolveCapTokens(setting: number | undefined, modelMaxInputTokens: number | undefined): number | undefined {
  const limits = [setting, modelMaxInputTokens].filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0);
  return limits.length ? Math.min(...limits) : undefined;
}

/** The model's own `countTokens`; chars/4 only when it is missing (engines ^1.90) or throws or answers nonsense. */
export async function countOrEstimate(model: { countTokens?: (text: string) => PromiseLike<number> } | undefined, text: string): Promise<number> {
  try {
    const fn = model?.countTokens;
    if (model && typeof fn === 'function') {
      const n = await fn.call(model, text);
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return n;
    }
  } catch {
    // fall through to the estimate
  }
  return estimateTokens(text);
}
