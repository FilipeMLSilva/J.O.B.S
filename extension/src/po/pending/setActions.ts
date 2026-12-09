// The lifecycle actions a set of tickets can be given in one go, and where each puts a ticket. No imports, so the registry's actions and the
// Pending changes hub can both read it without an import cycle.

export const SET_ACTIONS = ['markRefined', 'markBacklogReady', 'tagRefineByDevs', 'untagRefineByDevs'] as const;
export type SetAction = (typeof SET_ACTIONS)[number];
/** Where each set action puts a ticket: one already there is skipped. */
export const SET_ACTION_STAGE: Readonly<Record<SetAction, string>> = { markBacklogReady: 'Ready', markRefined: 'Refined', tagRefineByDevs: 'Refine by Devs', untagRefineByDevs: 'Refined' };
