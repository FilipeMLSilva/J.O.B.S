// The PO autonomy switches as the editor holds them (`jobs.po.autonomy.<id>`). The only autonomy file that imports `vscode`.

import * as vscode from 'vscode';
import { autonomousCount, PO_SWITCHES, type AutonomyState, type PoSwitchId } from './poAutonomy.js';

export function poAutonomyState(stopped: () => boolean): AutonomyState {
  return {
    get: (id: PoSwitchId) => vscode.workspace.getConfiguration('jobs.po.autonomy').get<boolean>(id),
    stopped,
  };
}

/** "Autonomous n of 6": the switches that are on; all zero while Stop all is engaged. */
export function poAutonomousCount(stopped: boolean): number {
  return autonomousCount(poAutonomyState(() => stopped));
}

export const poSwitchIds = PO_SWITCHES;
