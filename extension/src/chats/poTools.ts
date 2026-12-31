// Turns the Product Owner's tools on in VS Code's own chats when they are needed (agents.ts, PO_TOOLS_KEY): in PO mode, and in any mode from the first PO chat
// J.O.B.S opens in this window. `vscode`-free: the context key is set through a port (defaultAgentVscode.ts).

import type { ExecMode } from '../wizard/types.js';
import { isPoChat, PO_AGENT, poToolsValue } from './agents.js';

export class PoTools {
  private opened = false;
  private last: 'on' | 'off' | undefined;
  private port: { mode(): ExecMode | undefined; set(value: 'on' | 'off'): void } | undefined;

  wire(port: { mode(): ExecMode | undefined; set(value: 'on' | 'off'): void }): void {
    this.port = port;
    this.last = undefined;
    this.update();
  }

  /** Call on a mode change. */
  update(): void {
    if (!this.port) return;
    const v = poToolsValue(this.port.mode(), this.opened);
    if (v === this.last) return;
    this.last = v;
    this.port.set(v);
  }

  /** A chat opens: by its title, or by the agent it opens in. */
  opens(chat: { title?: string | undefined; agent?: string | undefined }): void {
    if (this.opened || !(chat.agent === PO_AGENT || (chat.title !== undefined && isPoChat(chat.title)))) return;
    this.opened = true;
    this.update();
  }
}

/** The window's one instance. */
export const poTools = new PoTools();
