// PO mode selects ITSM rows. The PO surface (po/cockpit/surface.ts) knows only its own tracker items and treats any other id as "nothing", so a click
// on an ITSM row in PO mode was dropped (B2a). The ITSM item opens the SAME focus as in Dev (cockpit/focus.ts, drawn by the shared renderer), so in PO mode a
// click on an ITSM row is answered by the cockpit's own selection, and while an ITSM item is selected the focus column is the shared focus, not the PO one.
// Pure: the panel asks, these decide.

import type { QueueItem } from '../queue/states.js';

const isItsmItem = (id: string | undefined, items: readonly Pick<QueueItem, 'id' | 'group'>[]): boolean => !!id && id.startsWith('itsm:') && items.some((i) => i.id === id && i.group === 'itsm');

/** Who answers a click on row `id` in PO mode: the cockpit's own ITSM selection, or the PO surface. */
export function poSelectOwner(id: string | undefined, items: readonly Pick<QueueItem, 'id' | 'group'>[]): 'itsm' | 'po' {
  return isItsmItem(id, items) ? 'itsm' : 'po';
}

/** Which focus the PO mode's right column shows: the shared ITSM focus while an ITSM item is selected, else the PO surface's. */
export function poFocusOwner(selected: string | undefined, items: readonly Pick<QueueItem, 'id' | 'group'>[]): 'itsm' | 'po' {
  return isItsmItem(selected, items) ? 'itsm' : 'po';
}
