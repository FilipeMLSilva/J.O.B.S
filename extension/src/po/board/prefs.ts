// The Board's per-user view preferences: the swimlane mode, which lanes are collapsed (per project), and the last project. Kept in the user's globalState; `vscode`-free,
// the memento is a port.

import type { Memento } from '../../chats/switch.js';
import type { LaneBy } from './model.js';

export const BOARD_PREFS_KEY = 'jobs.po.board.v1';

interface Stored {
  lane?: LaneBy;
  project?: string;
  /** `<project>|<lane id>` -> collapsed. */
  collapsed?: Record<string, boolean>;
}

export class BoardPrefs {
  constructor(private readonly memento: Memento) {}

  private read(): Stored {
    const raw = this.memento.get<Stored>(BOARD_PREFS_KEY);
    return raw && typeof raw === 'object' ? raw : {};
  }

  private write(next: Stored): void {
    void this.memento.update(BOARD_PREFS_KEY, next);
  }

  lane(): LaneBy {
    const l = this.read().lane;
    return l === 'assignee' || l === 'none' ? l : 'epic';
  }

  setLane(lane: LaneBy): void {
    this.write({ ...this.read(), lane });
  }

  project(): string | undefined {
    return this.read().project;
  }

  setProject(project: string): void {
    this.write({ ...this.read(), project });
  }

  /** The collapsed lanes of one project. */
  collapsed(project: string): Set<string> {
    const out = new Set<string>();
    for (const [k, v] of Object.entries(this.read().collapsed ?? {})) if (v && k.startsWith(`${project}|`)) out.add(k.slice(project.length + 1));
    return out;
  }

  setCollapsed(project: string, lane: string, collapsed: boolean): void {
    const s = this.read();
    const map = { ...(s.collapsed ?? {}) };
    if (collapsed) map[`${project}|${lane}`] = true;
    else delete map[`${project}|${lane}`];
    this.write({ ...s, collapsed: map });
  }
}
