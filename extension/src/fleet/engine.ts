// `J.O.B.S: Fleet view`: pick a ticket's plan, show one row per repo, and run
// the dependency drift check over the repos configured with a local path
// (the exposed `repos.json` when the mechanism is exposed, else `jobs.routing.repos`).
// Read-only: it never routes or changes a plan.

import { listItemDetail } from '../plan/format.js';
import type { PlanListItem } from '../plan/ports.js';
import { fleetMarkdown } from './format.js';
import type { DriftPayload, FleetPayload, FleetSettings, FleetSidecar, FleetUi, RoutingRepo } from './ports.js';

export interface FleetEngineOptions {
  sidecar: FleetSidecar;
  ui: FleetUi;
  settings: FleetSettings;
  storagePath: string;
}

export class FleetEngine {
  /** Where the repo list of the last view came from. */
  private source: 'repos.json' | 'setting' = 'setting';

  constructor(private readonly options: FleetEngineOptions) {}

  /** Expose Mechanism: when the exposed `repos.json` lists repos it is the source of truth
   * (the same rule routing uses); otherwise the `jobs.routing.repos` setting. */
  private async reposInUse(): Promise<RoutingRepo[]> {
    try {
      const exposed = await this.options.sidecar.request<{ exposed?: boolean; repos?: RoutingRepo[] }>('expose/repos', {});
      if (exposed.exposed === true && Array.isArray(exposed.repos)) {
        this.source = 'repos.json';
        return exposed.repos;
      }
    } catch {
      // An older sidecar without the method: the setting is the only source.
    }
    this.source = 'setting';
    return this.options.settings.readRepos();
  }

  /** Returns the markdown shown, or undefined when nothing was shown. Never throws. */
  async showFleet(ticketId?: string): Promise<string | undefined> {
    const { sidecar, ui, storagePath } = this.options;
    try {
      let id = ticketId;
      if (id === undefined) {
        const { plans } = await sidecar.request<{ plans: PlanListItem[] }>('plan/list', { storagePath });
        if (plans.length === 0) {
          ui.info('J.O.B.S: no plans yet, so there is no fleet to show.');
          return undefined;
        }
        id = await ui.pick(
          'Fleet view for which ticket?',
          plans.map((p) => ({ id: p.ticketId, label: p.ticketId, detail: listItemDetail(p) })),
        );
        if (id === undefined) return undefined;
      }
      const fleet = await sidecar.request<FleetPayload>('route/fleet', { storagePath, ticketId: id });

      const withPaths = (await this.reposInUse())
        .filter((r) => typeof r.path === 'string' && r.path.length > 0)
        .map((r) => ({ name: r.name, path: r.path as string }));
      let drift: DriftPayload | undefined;
      let note: string | undefined;
      if (withPaths.length < 2) {
        note = `Not checked: set a local path for at least two repos in ${this.source === 'repos.json' ? 'the exposed repos.json' : '"jobs.routing.repos"'}.`;
      } else {
        try {
          drift = await sidecar.request<DriftPayload>('route/drift', { repos: withPaths });
        } catch (err) {
          note = `Drift check failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      const markdown = fleetMarkdown(fleet, drift, note);
      await ui.showMarkdown(`Fleet ${id}`, markdown);
      return markdown;
    } catch (err) {
      ui.info(`J.O.B.S: could not show the fleet: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
