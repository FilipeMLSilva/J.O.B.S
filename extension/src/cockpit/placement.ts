// Where the cockpit opens, and which tab it replaces. Pure, so it is tested without VS Code.

export type CockpitHome = 'sidebar' | 'editor';

/**
 * Only a value the person set picks the side bar. The contributed default is ignored on purpose: an installed manifest older than the
 * running (live) bundle still declares `sidebar` as the default, and `get()` would return it.
 */
export function cockpitHome(set: { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown } | undefined): CockpitHome {
  const v = set?.workspaceFolderValue ?? set?.workspaceValue ?? set?.globalValue;
  return v === 'sidebar' ? 'sidebar' : 'editor';
}

/** VS Code's Welcome page: the tab API has no input type for it, so it shows as a tab labelled "Welcome" with no input. */
export function isWelcomeTab(tab: { label: string; input: unknown }): boolean {
  return tab.input === undefined && tab.label === 'Welcome';
}
