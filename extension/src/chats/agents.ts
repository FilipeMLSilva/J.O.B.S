// The J.O.B.S custom agents (extension/agents/*.agent.md, package.json `chatAgents`). `vscode`-free.
//

import type { ExecMode } from '../wizard/types.js';

export const DEV_AGENT = 'J.O.B.S Dev';
export const PO_AGENT = 'J.O.B.S PO';

/** The visible agents, by the `name` in their agent file. */
export const VISIBLE_AGENTS: readonly string[] = [DEV_AGENT, PO_AGENT];

/** The hidden sub-agents, by the `name` in their agent file. */
export const HIDDEN_AGENTS: readonly string[] = [
  'J.O.B.S Review',
  'J.O.B.S Configuration',
  'J.O.B.S Researcher',
  'J.O.B.S Planner',
  'J.O.B.S Developer',
];

/** The agent a chat opens in for a J.O.B.S mode. An unknown mode (the engine is not up yet) counts as Dev. */
export function agentForMode(mode: ExecMode | undefined): string {
  return mode === 'po' ? PO_AGENT : DEV_AGENT;
}
