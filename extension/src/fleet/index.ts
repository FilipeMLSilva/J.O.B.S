// Production wiring for `J.O.B.S: Fleet view` (the design notes C4). The one
// entry point extension.ts calls.

import * as vscode from 'vscode';
import { vsCodePlanUi } from '../plan/vscodePorts.js';
import { FleetEngine } from './engine.js';
import type { FleetSettings, FleetSidecar, RoutingRepo } from './ports.js';

const vsCodeFleetSettings: FleetSettings = {
  readRepos(): RoutingRepo[] {
    const repos = vscode.workspace.getConfiguration('jobs.routing').get<unknown>('repos');
    if (!Array.isArray(repos)) return [];
    return repos.filter(
      (r): r is RoutingRepo => typeof r === 'object' && r !== null && typeof (r as RoutingRepo).name === 'string',
    );
  },
};

export function startFleetView(context: vscode.ExtensionContext, sidecar: FleetSidecar): FleetEngine {
  const engine = new FleetEngine({
    sidecar,
    ui: vsCodePlanUi,
    settings: vsCodeFleetSettings,
    storagePath: context.globalStorageUri.fsPath,
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.fleetView', (ticketId?: unknown) => {
      engine.showFleet(typeof ticketId === 'string' ? ticketId : undefined).catch(() => undefined);
    }),
  );
  return engine;
}

export { FleetEngine } from './engine.js';
