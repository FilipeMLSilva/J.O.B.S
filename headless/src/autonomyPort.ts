// (M-2) for the headless CLI: the two approval-port callbacks that follow `jobs.autonomous.skip.*`. A pipeline question follows its own gate's
// switch (`skipsAction`); every other action follows "all seven on", exactly as the editor's port does.

import { allOn, skipsAction } from '../../extension/src/autonomy/perGate.js';
import type { HeadlessConfig } from './config.js';

export function portFor(config: Pick<HeadlessConfig, 'autonomousSkips'>): { autonomous: () => boolean; autonomousFor: (action: Parameters<typeof skipsAction>[1]) => boolean } {
  return { autonomous: () => allOn(config.autonomousSkips), autonomousFor: (action) => skipsAction(config.autonomousSkips, action) };
}
