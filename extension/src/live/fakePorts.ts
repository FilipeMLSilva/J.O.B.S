// Deterministic fakes for the live ports, used by *.test.ts. Every fake
// records what it was asked so tests assert the exact command lines.

import type { CommandResult } from '../wizard/types.js';
import type {
  AgentPollResult,
  CodingAgentPort,
  CommandRunner,
  GitInspectorPort,
  McpToolCaller,
  PlanDto,
  RepoResolver,
  Sleeper,
  StopCheck,
  TicketDto,
  TicketSourcePort,
} from './ports.js';

export type Responder = (command: string, args: string[]) => CommandResult | undefined;

export class RecordingRunner implements CommandRunner {
  readonly calls: { command: string; args: string[]; cwd?: string }[] = [];

  constructor(private readonly responder: Responder = () => undefined) {}

  async run(command: string, args: string[], opts?: { env?: Record<string, string>; cwd?: string }): Promise<CommandResult> {
    this.calls.push({ command, args, cwd: opts?.cwd });
    return this.responder(command, args) ?? { code: 127, stdout: '', stderr: `${command}: not scripted` };
  }

  /** `gh a b c` style lines, for compact assertions. */
  get lines(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(' '));
  }
}

export class FakeMcpTools implements McpToolCaller {
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];

  constructor(private readonly responder: (name: string, args: Record<string, unknown>) => unknown) {}

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ name, args });
    const result = this.responder(name, args);
    if (result instanceof Error) throw result;
    return result;
  }
}

export class FixedRepoResolver implements RepoResolver {
  constructor(private readonly repo = 'example-org/example-repo') {}
  async resolveRepo(): Promise<string> {
    return this.repo;
  }
}

export class RecordingSleeper implements Sleeper {
  readonly sleeps: number[] = [];
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
  }
}

export class FixedStopCheck implements StopCheck {
  constructor(public stopped = false) {}
  async isStopped(): Promise<boolean> {
    return this.stopped;
  }
}

export class FakeTicketSource implements TicketSourcePort {
  readonly requested: string[] = [];
  constructor(private readonly ticket: TicketDto | Error) {}
  async getTicket(key: string): Promise<TicketDto> {
    this.requested.push(key);
    if (this.ticket instanceof Error) throw this.ticket;
    return this.ticket;
  }
}

export class FakeCodingAgent implements CodingAgentPort {
  readonly assigned: { ticket: TicketDto; plan: PlanDto; runId?: string }[] = [];
  readonly polled: string[] = [];
  constructor(private readonly results: AgentPollResult[] = [{ status: 'pending' }]) {}
  async assign(ticket: TicketDto, plan: PlanDto, runId?: string): Promise<{ handle: string }> {
    this.assigned.push({ ticket, plan, runId });
    return { handle: 'example-org/example-repo#7' };
  }
  async poll(handle: string): Promise<AgentPollResult> {
    this.polled.push(handle);
    return this.results[Math.min(this.polled.length - 1, this.results.length - 1)];
  }
}

export class FakeGitInspector implements GitInspectorPort {
  async branchExists(): Promise<boolean> {
    return true;
  }
  async commits(): Promise<string[]> {
    return ['abc1234 add thing'];
  }
  async diffFiles(): Promise<string[]> {
    return ['src/thing.ts'];
  }
  async diffContent(): Promise<string> {
    return '+ const x = 1;';
  }
}
