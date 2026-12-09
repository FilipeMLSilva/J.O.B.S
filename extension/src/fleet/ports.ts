// fleet/*'s injectable seams (the design notes C4, "Fleet view"). The sidecar
// and UI seams are the plan view's; only the settings seam is new.

import type { PlanSidecar, PlanUi } from '../plan/ports.js';

export type { PlanSidecar as FleetSidecar, PlanUi as FleetUi };

/** One entry of the `jobs.routing.repos` setting. */
export interface RoutingRepo {
  name: string;
  path?: string;
  pathPrefixes?: string[];
  labels?: string[];
  keywords?: string[];
  dependsOn?: string[];
}

export interface FleetSettings {
  readRepos(): RoutingRepo[];
}

export type RepoState = 'done' | 'active' | 'needsRerun' | 'blocked' | 'waiting';

export interface FleetRepo {
  repo: string;
  state: RepoState;
  passed: number;
  total: number;
  blockedOn: string[];
}

export interface FleetPayload {
  ticketId: string;
  version: number;
  repos: FleetRepo[];
}

export interface DriftPayload {
  drift: Array<{
    package: string;
    kind: 'major' | 'minor';
    versions: Array<{ repo: string; version: string }>;
  }>;
  checked: Array<{ repo: string; packages: number }>;
}
