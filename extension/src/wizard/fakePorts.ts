// Deterministic fakes for every port in ports.ts, used by every wizard unit
// test (mirrors modelProvider.ts's StubModelProvider — no real filesystem,
// process, or network touched).

import { FakeJira, type FakeJiraSetup } from '../jira/fakeJira.js';
import { JiraAuthError, JiraHtmlError } from '../jira/errors.js';
import type {
  CommandRunner,
  CopilotChatDetector,
  CopilotModelInfo,
  CopilotPort,
  ProbePromptPort,
  FsPort,
  InstructionsConfigPort,
  McpConnection,
  McpLauncher,
  SecretInputPort,
  SecretVaultPort,
} from './ports.js';
import type { CommandResult } from './types.js';
import type { ResolvedTool } from './toolResolver.js';
import type { SetupHostPorts } from './engine.js';
import type { ModelAnswer, SetupPicker } from './setupProposal.js';

export class FakeFsPort implements FsPort {
  readonly files = new Map<string, string>();
  readonly writes: { path: string; content: string }[] = [];

  seed(path: string, content: string): void {
    this.files.set(normalize(path), content);
  }

  async exists(path: string): Promise<boolean> {
    const p = normalize(path).replace(/\/+$/, '');
    // a folder exists when a file is under it (as on a real disk)
    return this.files.has(p) || [...this.files.keys()].some((f) => f.startsWith(`${p}/`));
  }

  async list(path: string): Promise<string[]> {
    const dir = normalize(path).replace(/\/+$/, '');
    const out = new Set<string>();
    for (const f of this.files.keys()) if (f.startsWith(`${dir}/`)) out.add(f.slice(dir.length + 1).split('/')[0]!);
    return [...out];
  }

  async readFile(path: string): Promise<string> {
    const content = this.files.get(normalize(path));
    if (content === undefined) {
      throw new Error(`FakeFsPort: no such file ${path}`);
    }
    return content;
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(normalize(path), content);
    this.writes.push({ path, content });
  }

  async mkdirp(): Promise<void> {
    // In-memory fake: directories are implicit, nothing to create.
  }
}

function normalize(p: string): string {
  return p.replace(/\\/g, '/');
}

export type FakeCommandResponder = (command: string, args: string[]) => CommandResult | undefined;

export class FakeCommandRunner implements CommandRunner {
  readonly calls: { command: string; args: string[]; env?: Record<string, string> }[] = [];

  /** Present only after withTools(): maps a tool name to the absolute path the fake "finds". */
  resolve?: (name: string) => Promise<ResolvedTool>;

  constructor(private readonly responder: FakeCommandResponder = () => undefined) {}

  withTools(found: Record<string, string>): this {
    this.resolve = async (name) => (found[name] ? { name, path: found[name], via: 'process-path' } : { name });
    return this;
  }

  async run(
    command: string,
    args: string[],
    opts?: { env?: Record<string, string>; cwd?: string },
  ): Promise<CommandResult> {
    this.calls.push({ command, args, env: opts?.env });
    const result = this.responder(command, args);
    return result ?? { code: 127, stdout: '', stderr: `${command}: command not found` };
  }
}

export function fixedCopilotChatDetector(installed: boolean): CopilotChatDetector {
  return async () => installed;
}

export class FakeCopilotPort implements CopilotPort {
  calls = 0;
  /** Every prompt passed to `testRequest`, in call order — lets a test
   * assert the caller actually sent the prompt it claims to (e.g. the A5b
   * probe's literal production shape), not just that some prompt arrived. */
  readonly prompts: string[] = [];

  constructor(
    private readonly models: CopilotModelInfo[] = [{ id: 'gpt', name: 'company Copilot default' }],
    private readonly reply: { text: string; latencyMs: number } | Error = { text: 'ok', latencyMs: 800 },
  ) {}

  async listModels(): Promise<CopilotModelInfo[]> {
    return this.models;
  }

  async testRequest(prompt: string): Promise<{ text: string; latencyMs: number }> {
    this.calls += 1;
    this.prompts.push(prompt);
    if (this.reply instanceof Error) {
      throw this.reply;
    }
    return this.reply;
  }
}

/** Stands in for the sidecar-backed prompt source. The text is a marker, not
 * a copy of the real prompt — the real one exists only in Rust. */
export class FakeProbePromptPort implements ProbePromptPort {
  constructor(private readonly result: string | Error = 'FAKE-PROBE-PROMPT') {}

  async getProbePrompt(): Promise<string> {
    if (this.result instanceof Error) {
      throw this.result;
    }
    return this.result;
  }
}

export class FakeInstructionsConfigPort implements InstructionsConfigPort {
  constructor(
    private locations: Record<string, boolean> | undefined = undefined,
    private readonly defaultDir = '/home/user/.vscode/User/prompts',
    private activeDirs = new Set<string>(),
  ) {}

  setLocations(locations: Record<string, boolean> | undefined): void {
    this.locations = locations;
  }

  markActive(dir: string): void {
    this.activeDirs.add(normalize(dir));
  }

  async getInstructionsFilesLocations(): Promise<Record<string, boolean> | undefined> {
    return this.locations;
  }

  async getDefaultPromptsDir(): Promise<string> {
    return this.defaultDir;
  }

  async isLocationActive(dir: string): Promise<boolean> {
    return this.activeDirs.has(normalize(dir));
  }
}

export class FakeMcpConnection implements McpConnection {
  closed = false;
  /** What a real child would have printed to stderr; surfaces in a timeout message. */
  stderr = '';

  /** The responder may return a Promise (a slow server) or one that never settles (a server that never answers). */
  constructor(private readonly responder: (method: string, params?: unknown) => unknown) {}

  async call<T = unknown>(method: string, params?: unknown): Promise<T> {
    const result = await this.responder(method, params);
    if (result instanceof Error) {
      throw result;
    }
    return result as T;
  }

  stderrTail(): string {
    return this.stderr;
  }

  close(): void {
    this.closed = true;
  }
}

export class FakeMcpLauncher implements McpLauncher {
  launches: { env?: Record<string, string> }[] = [];
  lastConnection: FakeMcpConnection | undefined;
  /** Set before launching: what the next connection's `stderrTail()` returns. */
  stderr = '';

  constructor(private readonly responder: (method: string, params?: unknown, env?: Record<string, string>) => unknown) {}

  async launch(env?: Record<string, string>): Promise<McpConnection> {
    this.launches.push({ env });
    const connection = new FakeMcpConnection((method, params) => this.responder(method, params, env));
    connection.stderr = this.stderr;
    this.lastConnection = connection;
    return connection;
  }
}

export class FakeSecretInputPort implements SecretInputPort {
  requests: { promptId: string; description: string }[] = [];

  constructor(private readonly value: string) {}

  async getSecret(promptId: string, description: string): Promise<string> {
    this.requests.push({ promptId, description });
    return this.value;
  }
}

/** In-memory stand-in for the password box plus SecretStorage. `typed` is what
 * the user would enter; `null` models cancelling the box. */
export class FakeSecretVault implements SecretVaultPort {
  readonly stored = new Map<string, string>();
  readonly prompts: string[] = [];

  constructor(private typed: string | null = null) {}

  type(value: string | null): void {
    this.typed = value;
  }

  async has(promptId: string): Promise<boolean> {
    return this.stored.has(promptId);
  }

  async capture(promptId: string, description: string): Promise<boolean> {
    this.prompts.push(description);
    if (this.typed === null) return false;
    this.stored.set(promptId, this.typed);
    return true;
  }

  async clear(promptId: string): Promise<void> {
    this.stored.delete(promptId);
  }

  async getSecret(promptId: string, description: string): Promise<string> {
    const have = this.stored.get(promptId);
    if (have !== undefined) return have;
    if (!(await this.capture(promptId, description))) throw new Error(`no value entered for ${promptId}`);
    return this.stored.get(promptId)!;
  }
}

/**
 * A Jira factory for the wizard's `jira` port: every address gets a `FakeJira` (project ENG, the user alice). `made` records the address and token each
 * client was made with (the token only ever as given by the test), `served` limits which addresses answer (others fail like a wrong
 * context path: a web page), and `setup` is passed to each client.
 */
export function fakeJiraFor(opts: { served?: string[]; badTokens?: string[]; setup?: FakeJiraSetup; projects?: { key: string; name: string }[] } = {}): ((url: string, token: string) => FakeJira) & { made: { url: string; token: string }[] } {
  const made: { url: string; token: string }[] = [];
  const make = (url: string, token: string): FakeJira => {
    made.push({ url, token });
    const wrong = opts.served && !opts.served.includes(url);
    const html = new JiraHtmlError(new URL(url).host, 404);
    const refused = new JiraAuthError(new URL(url).host);
    return new FakeJira({
      url,
      projects: opts.projects ?? [{ key: 'ENG', name: 'Engineering' }],
      ...(wrong ? { fail: { serverInfo: html, myself: html, projects: html, fields: html } } : {}),
      ...(opts.badTokens?.includes(token) ? { fail: { myself: refused } } : {}),
      ...(opts.setup ?? {}),
    });
  };
  return Object.assign(make, { made });
}

/** An MCP-shaped responder: the `initialize` handshake, then `tools/call` for the Confluence proof tool. */
export function mcpToolResponder(overrides: Partial<Record<'initialize' | 'tools/list' | 'confluence_search', () => unknown>> = {}): (method: string, params?: unknown) => unknown {
  const text = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  return (method, params) => {
    if (method === 'initialize') return overrides.initialize?.() ?? { protocolVersion: '2024-11-05', capabilities: {} };
    if (method === 'tools/list') {
      return overrides['tools/list']?.() ?? { tools: ['confluence_search', 'confluence_get_page'].map((name) => ({ name })) };
    }
    const name = method === 'tools/call' ? (params as { name?: string }).name : undefined;
    if (name === 'confluence_search') return overrides.confluence_search?.() ?? text({ results: [{ title: 'Home' }] });
    return new Error(`unexpected method ${method} ${name ?? ''}`);
  };
}

// --- Stage I: the setup proposal step -----------------------------------------------------------------------------------

/** The editor side of the setup inspection: open folders, `jobs.*` settings (by key without the prefix), env, a scripted light-model picker. */
export class FakeSetupHost implements SetupHostPorts {
  readonly values = new Map<string, unknown>();
  readonly envVars: Record<string, string> = {};
  readonly reports: string[] = [];
  readonly pickerCalls: Record<string, string>[] = [];
  answer: ModelAnswer | Error = { ok: false, message: 'no model in this test' };
  folderList: string[] = ['/work/orders-api'];
  withPicker = false;

  folders(): string[] {
    return this.folderList;
  }
  setting(key: string): unknown {
    return this.values.get(key);
  }
  env(name: string): string | undefined {
    return this.envVars[name];
  }
  get picker(): SetupPicker | undefined {
    if (!this.withPicker) return undefined;
    return {
      ask: async (vars) => {
        this.pickerCalls.push(vars);
        if (this.answer instanceof Error) throw this.answer;
        return this.answer;
      },
    };
  }
  report(reason: string): void {
    this.reports.push(reason);
  }
}

/** Answers `git remote -v`, `git branch` and `git log` for the one open folder; every other command falls through. */
export function gitResponder(answers: { remote?: string; branches?: string; log?: string }): FakeCommandResponder {
  return (command, args) => {
    if (command !== 'git') return undefined;
    const stdout = args[0] === 'remote' ? answers.remote : args[0] === 'branch' ? answers.branches : args[0] === 'log' ? answers.log : '';
    return { code: 0, stdout: stdout ?? '', stderr: '' };
  };
}
