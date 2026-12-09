// Node-side wiring for record mode: a tee around `child_process.spawn` that keeps the raw bytes the MCP client wrote
// and the raw lines the server wrote, so the recorded tape holds framing, not a parsed re-serialisation. vscode-free.

import { spawn } from 'node:child_process';
import { NodeMcpLauncher } from '../wizard/mcpClient.js';
import type { McpRecordingSession, TranscriptEvent } from './record.js';

/** `spawn` that also appends every stdin write, stdout line and stderr text to `events`. */
export function teeSpawner(events: TranscriptEvent[], now: () => number = Date.now): typeof spawn {
  const tee = ((...args: unknown[]) => {
    const child = (spawn as unknown as (...a: unknown[]) => ReturnType<typeof spawn>)(...args);
    const stdin = child.stdin as unknown as { write: (chunk: Buffer | string, ...rest: unknown[]) => boolean };
    const realWrite = stdin.write.bind(stdin);
    stdin.write = (chunk, ...rest) => {
      for (const line of String(chunk).split('\n')) if (line.trim()) events.push({ dir: 'out', line: line + '\n', at: now() });
      return realWrite(chunk, ...rest);
    };
    let pending = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      for (;;) {
        const nl = pending.indexOf('\n');
        if (nl === -1) break;
        events.push({ dir: 'in', line: pending.slice(0, nl + 1), at: now() });
        pending = pending.slice(nl + 1);
      }
    });
    child.stderr!.on('data', (chunk: Buffer) => events.push({ dir: 'err', line: chunk.toString('utf8'), at: now() }));
    return child;
  }) as unknown as typeof spawn;
  return tee;
}

/** Opens the pinned MCP server (`command`/`args` as the wizard pins them) through the tee. */
export async function openRecordedMcp(env: Record<string, string>, command = 'uvx', args: string[] = ['mcp-atlassian']): Promise<McpRecordingSession> {
  const events: TranscriptEvent[] = [];
  const launcher = new NodeMcpLauncher(command, args, undefined, teeSpawner(events));
  const connection = await launcher.launch(env);
  return { connection, transcript: () => events };
}
