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
  'J.O.B.S Flow',
  'J.O.B.S Researcher',
  'J.O.B.S Planner',
  'J.O.B.S Developer',
];

/**
 * The Product Owner's tools (62 of 122). They cost about 10,000 tokens in every message of a chat that lists them, so only a PO chat does: a chat
 * J.O.B.S serves gets its list from `toolsForChat`; in VS Code's own chats the `when` of each PO tool in package.json reads PO_TOOLS_KEY.
 */
export const isPoTool = (name: string): boolean => /^jobs(?:_po|Po)[A-Z]/.test(name);
/** `PO - KEY`, and `Creating - ...` for tickets and batches not made yet. */
export const isPoChat = (title: string): boolean => /^(?:PO|Creating) - /.test(title);
export const toolsForChat = <T extends { name: string }>(title: string, tools: readonly T[]): T[] => (isPoChat(title) ? [...tools] : tools.filter((t) => !isPoTool(t.name)));

/** The service a tool drives, when the person has to set one up first. Without it the tool can only answer "not set up", so it is not offered
 * (package.json `when` in VS Code's own chats, `offered` in the chats J.O.B.S serves). */
export const serviceOfTool = (name: string): 'aws' | 'itsm' | undefined => (/^jobs(?:_aws|Aws)[A-Z]/.test(name) ? 'aws' : /^jobs(?:_itsm|Itsm)[A-Z]/.test(name) ? 'itsm' : undefined);
export const SERVICE_WHEN = { aws: 'config.jobs.aws.enabled', itsm: 'config.jobs.itsm.enabled && config.jobs.servicenow.url' } as const;
export const offered = <T extends { name: string }>(tools: readonly T[], on: { aws: boolean; itsm: boolean }): T[] =>
  tools.filter((t) => {
    const s = serviceOfTool(t.name);
    return !s || on[s];
  });

/** The context key: `off` in Dev mode until a PO chat opens in this window. Anything else, or not set yet, leaves the tools on. */
export const PO_TOOLS_KEY = 'jobs.poTools';
export const poToolsValue = (mode: ExecMode | undefined, poChatOpened: boolean): 'on' | 'off' => (mode === 'po' || poChatOpened ? 'on' : 'off');

/** The agent a chat opens in for a J.O.B.S mode. An unknown mode (the engine is not up yet) counts as Dev. */
export function agentForMode(mode: ExecMode | undefined): string {
  return mode === 'po' ? PO_AGENT : DEV_AGENT;
}
