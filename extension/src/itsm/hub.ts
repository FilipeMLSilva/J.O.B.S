// Where the cockpit hands its ITSM host to the ITSM language-model tools (lmtools/itsmTools.ts). The cockpit panel sets it
// when it opens and clears it when it closes; the tools read it lazily, so a tool call before the cockpit is open answers "not connected", never throws.
// Free of `vscode`.

import type { ItsmToolPorts } from '../lmtools/itsmTools.js';

let ports: ItsmToolPorts | undefined;

export function setItsmToolPorts(p: ItsmToolPorts | undefined): void {
  ports = p;
}

export function itsmToolPorts(): ItsmToolPorts | undefined {
  return ports;
}
