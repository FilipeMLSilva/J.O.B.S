// The wizard's test read (and Verify's ITSM row): one read exactly as the ITSM section does it (same base scope, the filter if one is set),
// reported as a count and the person's assignment groups. Never an empty answer without a reason. vscode-free.

import type { ItsmTestRead } from '../wizard/itsmStep.js';
import { effectiveFilter } from './filterTest.js';
import { readItsm, type ItsmReader } from './read.js';

export type ItsmTestPort = ItsmReader;

export async function itsmTestRead(snow: ItsmTestPort, s: { filter?: string; name?: string } = {}): Promise<ItsmTestRead> {
  try {
    const filter = await effectiveFilter(snow, s);
    const snap = await readItsm(snow, { ...(filter ? { filter } : {}) });
    const groups = snap.groups.map((g) => g.name).filter(Boolean);
    const n = snap.records.length;
    const where = `${snap.me.name || snap.me.userName}, in ${groups.length} group${groups.length === 1 ? '' : 's'}`;
    if (n === 0) {
      return {
        ok: true,
        count: 0,
        groups,
        text: filter
          ? `The read worked (${where}) and your filter matches no record in your scope right now.`
          : `The read worked (${where}), and no active record is assigned to you or your groups, on your watch list or opened by you right now.`,
      };
    }
    return { ok: true, count: n, groups, text: `${n} record${n === 1 ? '' : 's'} in your scope (${where})${filter ? ', narrowed by your filter' : ''}.` };
  } catch (err) {
    return { ok: false, text: err instanceof Error ? err.message : String(err) };
  }
}
