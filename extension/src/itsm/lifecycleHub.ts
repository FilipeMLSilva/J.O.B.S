// Where the cockpit hands the ITSM lifecycle's pipeline hooks to the parts that see the pipeline's milestones (devagent/pipeline/publish.ts through
// jira/lifecycleFeed.ts `publishLifecycle`, and the Jira lifecycle feed's merged-PR events). Set when the cockpit opens, cleared when it closes; read lazily, so a
// milestone before the cockpit is open simply is not an ITSM one (nothing throws). Free of `vscode`.

import type { Milestone, PrFacts } from './lifecycle.js';

export interface ItsmLifecycleHooks {
  /** A pipeline milestone of a Jira ticket: a no-op unless that ticket belongs to an ITSM ticket. Never throws. */
  milestone(jiraKey: string, kind: Milestone, pr?: Partial<Pick<PrFacts, 'url' | 'title' | 'branch'>>): Promise<unknown>;
  /** The Jira ticket's pull request merged; true when it belongs to an ITSM ticket (the ITSM lifecycle then owns what follows, not "Move to Done"). */
  merged(jiraKey: string, pr: PrFacts): Promise<boolean>;
}

let hooks: ItsmLifecycleHooks | undefined;

export function setItsmLifecycleHooks(h: ItsmLifecycleHooks | undefined): void {
  hooks = h;
}

export function itsmLifecycleHooks(): ItsmLifecycleHooks | undefined {
  return hooks;
}
