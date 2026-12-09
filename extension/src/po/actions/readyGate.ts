// close-out: the ONE gate in front of "backlog ready". A ticket becomes backlog ready only when its Definition of Ready holds (every line, the open ones named), and the developers read the
// research on the ticket (the "PO Research" section is written first, then the label). Before this file the panel's Mark backlog ready action ran the gate and the Board's button, its
// right-click "Move to Backlog ready" and the moved-back card's move all went through `moveTicket`, which wrote the label with no check at all (found by the real-window run: SHOP-21 went
// to Backlog ready with research never run). Both actions now call `backlogReadyGate`; a second mechanism is a defect. A leaf module (the actions import it, it imports no action).

import { markReadyRefusal, type Readiness } from '../../research/po/readiness.js';
import { PoRefuse } from './refuse.js';
import type { PoActionPorts } from './types.js';

/** The Definition of Ready of a ticket or draft. When the check exists and cannot be made, that is a refusal in words: a check that could not run is never a pass. */
export async function readinessOf(ports: PoActionPorts, key: string): Promise<{ ready?: Readiness; problem?: string }> {
  const check = ports.research?.readiness;
  if (!check) return {};
  try {
    return { ready: await check.call(ports.research, key) };
  } catch (err) {
    return { problem: `${key} was not written to: what is still open before it is ready could not be checked (${err instanceof Error ? err.message : String(err)}). Try again.` };
  }
}

const preview = (text: string): string => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 160 ? `${t.slice(0, 157)}...` : t;
};

/** The sentence the person's yes covers when a "PO Research" section goes into the description. */
export const sectionText = (ports: PoActionPorts, key: string): string => {
  const section = ports.research?.section?.(key);
  if (!section) return '';
  const lines = section.split('\n').slice(1);
  return ` It also writes a "PO Research" section of ${lines.length} line${lines.length === 1 ? '' : 's'} into the description, for the developers: ${preview(lines.join(' '))}`;
};

/**
 * Refuses (throws, in words, nothing written) unless every line of the Definition of Ready holds; otherwise returns the "PO Research" section to write before the label, or undefined when
 * there is none. When no research check is wired in this window there is nothing to judge and the move goes on as before (Dev-only builds, tests of the label write itself).
 */
export async function backlogReadyGate(ports: PoActionPorts, key: string): Promise<string | undefined> {
  const check = await readinessOf(ports, key);
  if (check.problem) throw new PoRefuse('failed', check.problem);
  const refusal = check.ready ? markReadyRefusal(check.ready) : undefined;
  if (refusal) throw new PoRefuse('invalid', refusal);
  return ports.research?.section?.(key) || undefined;
}
