// The second entry point of the ONE configuration agent. "Agentic Setup Wizard" is the first run (handover.ts); "Configure J.O.B.S" is
// the free-form chat from the Configuration menu, Settings and Agents. `vscode`-free: the host's ports come in. The chat is opened with the shared
// `openNamedChat` (handoff/chat.ts: new session, `/rename`, the first message); a chat already open is only brought to the front.

import { openNamedChat, type OpenPorts } from '../handoff/chat.js';
import { DEV_AGENT } from '../chats/agents.js';
import { SETUP_AGENT } from './handover.js';

export const CONFIGURE_CHAT_TITLE = 'Configure J.O.B.S';

/** The opener: free-form, no scan facts. The agent file holds the rules; this only says which mode it works in. */
export function configurePrompt(seed?: string): string {
  const ask = seed?.trim() ? `\nMy request: ${seed.trim()}` : "\nAsk me, in one short line, what I want to change or understand.";
  return `I want to configure J.O.B.S by chatting (hand it to the ${SETUP_AGENT} sub-agent, in its free-form configure mode, not the first-run setup). Read jobsConfigCatalog first and never guess a setting key. Change anything I ask through jobsSetupApply or jobsAgentsAssign (I approve each card), check each change with jobsSetupVerify, and explain in plain words when I ask what something does or why something happened.${ask}`;
}

export interface ConfigureChatPorts extends OpenPorts {
  /** Brings the chat named `title` to the front. False when none is open. */
  focus(title: string): Promise<boolean>;
  /** Sends a message into the chat in focus. */
  submit(query: string, agent: string): Promise<void>;
  /** The visible agent of the current J.O.B.S mode (J.O.B.S Dev when absent). */
  modeAgent?(): string;
}

export type ConfigureOutcome = { how: 'opened' | 'focused' | 'sent' | 'fallback'; title: string; error?: string };

export const openConfigureChat = (ports: ConfigureChatPorts, seed?: string): Promise<ConfigureOutcome> =>
  openHelperChat(ports, { title: CONFIGURE_CHAT_TITLE, query: configurePrompt(seed), tag: 'jobs-configure', agent: SETUP_AGENT, ...(seed?.trim() ? { more: configurePrompt(seed) } : {}) });

/** A chat that J.O.B.S hands to one of its hidden agents. `more`: what an open chat is told; without it that chat is only brought to the front. */
export interface HelperChat {
  title: string;
  query: string;
  tag: string;
  agent: string;
  more?: string;
}
export async function openHelperChat(ports: ConfigureChatPorts, c: HelperChat): Promise<ConfigureOutcome> {
  const { title, query } = c;
  const agent = ports.modeAgent?.() ?? DEV_AGENT;
  try {
    if (await ports.focus(title)) {
      if (c.more) {
        await ports.submit(c.more, agent);
        return { how: 'sent', title };
      }
      return { how: 'focused', title };
    }
    const out = await openNamedChat(ports, { title, query, agent, tag: c.tag });
    if (out.ok) return { how: 'opened', title };
    await ports.clipboard(query);
    ports.toast(`J.O.B.S could not open the ${title} chat (${out.error ?? 'unknown'}). The message is on your clipboard: paste it into a new chat with the ${c.agent} agent.`);
    return { how: 'fallback', title, error: out.error ?? 'unknown' };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { how: 'fallback', title, error: reason };
  }
}
