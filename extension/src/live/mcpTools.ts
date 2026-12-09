// McpToolCaller over the wizard's `McpConnection`: performs the MCP
// `initialize` handshake once, then calls tools with `tools/call`. The
// connection itself is launched by the wizard's own `connectAtlassianMcp`
// (pinned `uvx mcp-atlassian`, PAT from a VS Code secret prompt, held only
// in that process's environment) — this file adds nothing about credentials.

import type { McpConnection } from '../wizard/ports.js';
import type { McpToolCaller } from './ports.js';
import { MCP_CLIENT_INFO } from '../version.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export class McpConnectionToolCaller implements McpToolCaller {
  private initialized: Promise<void> | undefined;

  /** `verify` runs once after the handshake (J17: the connector must list the tool the work needs); a throw closes the connection. */
  constructor(
    private readonly connection: McpConnection,
    private readonly verify?: (connection: McpConnection) => Promise<void>,
  ) {}

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.ensureInitialized();
    return this.connection.call('tools/call', { name, arguments: args });
  }

  close(): void {
    this.connection.close();
  }

  private ensureInitialized(): Promise<void> {
    this.initialized ??= this.connection
      .call('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { ...MCP_CLIENT_INFO },
      })
      .then(async () => {
        this.connection.notify?.('notifications/initialized', {});
        await this.verify?.(this.connection);
      })
      .catch((err: unknown) => {
        this.initialized = undefined; // let the next call retry the handshake
        if (this.verify) this.connection.close(); // a connector that failed verification is not kept
        throw err;
      });
    return this.initialized;
  }
}
