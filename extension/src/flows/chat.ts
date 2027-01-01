// "Ask J.O.B.S Flow": the chat where a flow is made or changed in words. It opens in the visible agent of the mode, which hands it to the hidden J.O.B.S Flow
// agent, as the Configure J.O.B.S chat does (wizard/configureChat.ts, whose opener this uses). Free of `vscode`.

import { openHelperChat, type ConfigureChatPorts, type ConfigureOutcome } from '../wizard/configureChat.js';

export const FLOW_AGENT = 'J.O.B.S Flow';
export const FLOW_CHAT_TITLE = 'J.O.B.S Flow';

/** The first message. `flow` is the one on the screen when the button was pressed. */
export function flowPrompt(flow?: string): string {
  return `I want to work on my J.O.B.S flows by chatting (hand it to the ${FLOW_AGENT} sub-agent, with my words as I write them). Read jobsFlowRead first and never guess a block, a tag or a name. Show every change with jobsFlowPropose: I keep it or discard it on the canvas, and I switch a flow on myself.\n${flow ? `The flow "${flow}" is open on my screen. Say in one line what it does, then ask me what I want to change.` : 'Ask me, in one short line, what should happen by itself.'}`;
}

/** A chat that is open already is only brought to the front: jobsFlowRead says which flow is on the screen, so telling it costs no model call. */
export const openFlowChat = (ports: ConfigureChatPorts, flow?: string): Promise<ConfigureOutcome> =>
  openHelperChat(ports, { title: FLOW_CHAT_TITLE, query: flowPrompt(flow), tag: 'jobs-flow', agent: FLOW_AGENT });
