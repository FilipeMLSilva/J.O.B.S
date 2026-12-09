// D7 + C4: the `jobs.context.maxChars` cap and the `jobs.routing.repos` routing
// config as run-request params, the same way `budgetParams.ts` sends the
// budget limits. The sidecar's `context_rpc::cap_from_params` reads
// `maxContextChars` (an explicit 0 means "no cap"; an absent source sends
// nothing, so the sidecar's own default applies); `live_rpc` reads
// `routeConfig` and `searchRoots`.

export interface ContextParams {
  maxContextChars?: number;
}

export function contextParams(read?: () => number | undefined): ContextParams {
  if (!read) return {};
  const value = read();
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return {};
  return { maxContextChars: Math.floor(value) };
}

/** One `jobs.routing.repos` entry, as the setting declares it (camelCase, as `jobs-route` reads it). */
export interface RoutingRepo {
  name: string;
  path?: string;
  pathPrefixes?: string[];
  labels?: string[];
  keywords?: string[];
  dependsOn?: string[];
}

export interface RoutingSettings {
  /** `jobs.routing.repos`. */
  repos: RoutingRepo[];
  /** `jobs.repo`: the single-repo default, used when no routing rule fires. */
  defaultRepo?: string;
  /** The workspace's parent folder, where sibling repos are looked for. */
  searchRoots?: string[];
}

export interface RouteParams {
  routeConfig?: { repos: RoutingRepo[]; defaultRepo?: string };
  searchRoots?: string[];
}

export function routeParams(read?: () => RoutingSettings | undefined): RouteParams {
  const settings = read?.();
  if (!settings) return {};
  const repos = (settings.repos ?? []).filter((r) => r && typeof r.name === 'string' && r.name.trim().length > 0);
  // Expose Mechanism: with an exposed repos.json the sidecar routes from that file even when the
  // setting lists no repos, and still needs the search roots to find a repo's checkout.
  if (repos.length === 0) return settings.searchRoots && settings.searchRoots.length > 0 ? { searchRoots: settings.searchRoots } : {};
  const defaultRepo = settings.defaultRepo?.trim();
  return {
    routeConfig: { repos, ...(defaultRepo ? { defaultRepo } : {}) },
    searchRoots: settings.searchRoots ?? [],
  };
}
