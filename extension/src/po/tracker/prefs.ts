// The tracker's per-user view preferences: which groups are collapsed. Watching can be long, so it starts collapsed (with its count); the
// choice is kept per user (globalState in the extension, not per workspace). `vscode`-free; the memento is a port.

import type { Memento } from '../../chats/switch.js';
import type { TrackerGroup } from './types.js';

export const COLLAPSED_KEY = 'jobs.po.tracker.collapsed.v1';

const DEFAULT_COLLAPSED: Readonly<Record<TrackerGroup, boolean>> = { 'needs-you': false, running: false, watching: true };

export class PoViewPrefs {
  constructor(private readonly memento: Memento) {}

  private read(): Partial<Record<TrackerGroup, boolean>> {
    const raw = this.memento.get<Partial<Record<TrackerGroup, boolean>>>(COLLAPSED_KEY);
    return raw && typeof raw === 'object' ? raw : {};
  }

  isCollapsed(group: TrackerGroup): boolean {
    return this.read()[group] ?? DEFAULT_COLLAPSED[group];
  }

  setCollapsed(group: TrackerGroup, collapsed: boolean): void {
    void this.memento.update(COLLAPSED_KEY, { ...this.read(), [group]: collapsed });
  }
}
