// Replay adapters: recorded contracts served through the SAME ports the extension's fakes stand in for
// (CommandRunner for `gh`, CopilotPort for `vscode.lm`; the MCP server is replayed by a real child process,
// test-fixtures/mock-mcp/replay-server.mjs). Every adapter fails loudly on a request that has no recording: a client
// that asks for something the real tool never answered must fail here, not pass against our own invention.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandRunner, CopilotModelInfo, CopilotPort } from '../wizard/ports.js';
import type { ResolvedTool } from '../wizard/toolResolver.js';
import type { CommandResult } from '../wizard/types.js';
import { parseTapes, type CommandInteraction, type LmInteraction, type Tape } from './format.js';

export class ContractViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractViolation';
  }
}

/** The contracts folder of the lab (`JOBS/contracts`). */
export function contractsDir(): string {
  return path.resolve(__dirname, '..', '..', '..', 'contracts');
}

export function loadContractFile(file: string): Tape[] {
  return parseTapes(fs.readFileSync(file, 'utf8'), path.basename(file));
}

/** Every tape in every `*.jsonl` of a folder, with the file it came from. */
export function loadContractDir(dir: string = contractsDir()): { file: string; tape: Tape }[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()
    .flatMap((f) => loadContractFile(path.join(dir, f)).map((tape) => ({ file: path.join(dir, f), tape })));
}

export function argvMatches(pattern: string[], argv: string[]): boolean {
  return pattern.length === argv.length && pattern.every((p, i) => p === '*' || p === argv[i]);
}

/** A `CommandRunner` that answers from a `gh` tape and nothing else. */
export class RecordedCommandRunner implements CommandRunner {
  readonly calls: { command: string; args: string[] }[] = [];
  private readonly used = new Set<string>();

  constructor(private readonly tape: Tape) {}

  async resolve(name: string): Promise<ResolvedTool> {
    return name === this.tape.header.tool ? { name, path: `/recorded/bin/${name}`, via: 'process-path' } : { name };
  }

  async run(command: string, args: string[], opts?: { env?: Record<string, string> }): Promise<CommandResult> {
    this.calls.push({ command, args });
    if (command !== this.tape.header.tool) {
      throw new ContractViolation(`no recording for command '${command}' (this contract covers '${this.tape.header.tool}')`);
    }
    const hit = (this.tape.interactions as CommandInteraction[]).find(
      (i) => argvMatches(i.request.argv, args) && Object.entries(i.request.env ?? {}).every(([k, v]) => opts?.env?.[k] === v),
    );
    if (!hit) {
      const known = (this.tape.interactions as CommandInteraction[]).map((i) => `  ${command} ${i.request.argv.join(' ')}`).join('\n');
      throw new ContractViolation(`no recording for: ${command} ${args.join(' ')}\nrecorded calls:\n${known}`);
    }
    this.used.add(hit.id);
    return { code: hit.response.exitCode, stdout: hit.response.stdout, stderr: hit.response.stderr };
  }

  /** Interactions no call reached (a contract nobody exercises is a stale one). */
  unused(): string[] {
    return (this.tape.interactions as CommandInteraction[]).filter((i) => !this.used.has(i.id)).map((i) => i.id);
  }
}

/** A `CopilotPort` that answers from a `copilot-lm` tape. */
export class RecordedCopilotPort implements CopilotPort {
  constructor(private readonly tape: Tape) {}

  private find(match: (i: LmInteraction) => boolean, what: string): LmInteraction {
    const hit = (this.tape.interactions as LmInteraction[]).find(match);
    if (!hit) throw new ContractViolation(`no recording for ${what}`);
    return hit;
  }

  async listModels(): Promise<CopilotModelInfo[]> {
    const hit = this.find((i) => i.request.op === 'listModels', 'vscode.lm.selectChatModels');
    return (hit.response.models ?? []).map((m) => ({ id: m.id, name: m.name }));
  }

  async testRequest(prompt: string): Promise<{ text: string; latencyMs: number }> {
    const hit = this.find((i) => i.request.op === 'sendRequest' && i.request.prompt === prompt, `a vscode.lm request with prompt ${JSON.stringify(prompt)}`);
    if (hit.response.error) throw new Error(hit.response.error);
    return { text: hit.response.text ?? '', latencyMs: hit.timingMs };
  }
}
