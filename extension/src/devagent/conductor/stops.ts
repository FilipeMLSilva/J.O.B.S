// A plan that stops (a need no tool can do, or the plan checks refused it twice) must SHOW its list on the EXISTING needs-you card. The card keeps
// only the first CARD_CHARS characters of the text (the ledger's `gateText`), so the list is built to fit them: whole items first, a long one clipped in the middle of its
// head (never its tail, which carries the missing capability), and what does not fit is COUNTED ("and N more"). The full list stays in Activity. Copy only: no new card.

/** What the Needs you card keeps of a stop's text (cockpit/ledger.ts `stopped`). */
export const CARD_CHARS = 400;
/** The least room an item gets before fewer items are shown instead. */
const MIN_EACH = 110;

export interface StopItem {
  head: string;
  /** Kept whole when the item is clipped (for example "(missing capability: k8s.write)"). */
  tail?: string;
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.max(1, n - 1)).trimEnd()}…`);

export function planStopText(lead: string, items: readonly StopItem[], end = 'Nothing was written.'): string {
  const n = items.length;
  const more = (k: number): string => (k < n ? ` and ${n - k} more (the whole list is in Activity).` : '.');
  const room = CARD_CHARS - lead.length - end.length - 2 - 50;
  const k = Math.max(1, Math.min(n, Math.floor(room / (MIN_EACH + 2))));
  const each = Math.floor(room / k) - 2;
  const shown = items.slice(0, k).map((it) => (it.tail ? `${clip(it.head, Math.max(20, each - it.tail.length - 1))} ${it.tail}` : clip(it.head, each)));
  return `${lead} ${shown.join('; ')}${more(k)} ${end}`;
}
