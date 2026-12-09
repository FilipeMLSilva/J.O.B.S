// plan/*'s injectable seams (the design notes C3, "Show plan"). engine.ts
// depends only on these; vscodePorts.ts has the real `vscode` versions and
// fakePorts.ts the doubles.

export interface PlanSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface PickItem {
  id: string;
  label: string;
  detail?: string;
}

export interface PlanUi {
  /** Ask which item; undefined when the person dismisses the picker. */
  pick(title: string, items: PickItem[]): Promise<string | undefined>;
  /** Show a markdown document (a read-only view). */
  showMarkdown(title: string, markdown: string): Promise<void>;
  info(message: string): void;
}

export type MilestoneState = 'unstarted' | 'inProgress' | 'passed' | 'needsRerun';

export interface PlanMilestone {
  id: string;
  name: string;
  breakpoint: string;
  repo?: string;
  deps: string[];
  state: MilestoneState;
}

export interface PlanVersionEntry {
  version: number;
  reason: string;
  change: string;
}

export interface PlanPayload {
  version: number;
  milestones: PlanMilestone[];
  history: PlanVersionEntry[];
}

export interface PlanListItem {
  ticketId: string;
  version: number;
  milestones: number;
  passed: number;
  needsRerun: number;
}
