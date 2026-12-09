import type { PrRow, PrStatus } from '../viewers/types.js';

/** The row with how far behind its base the branch is; when that is not known (not read yet, or the read failed) the row says so and Merge stays off. */
export function withBehindOf(pr: PrRow, status: Pick<PrStatus, 'behindBy'> | undefined): PrRow {
  return status?.behindBy !== undefined ? { ...pr, behindBy: status.behindBy } : { ...pr, behindUnknown: true };
}
