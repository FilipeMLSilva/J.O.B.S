// Record mode: a FIXED, READ-ONLY probe set run once at work, captured as contract tapes and scrubbed as they are
// built (see scrub.ts), so the only thing that ever leaves the work machine is a file already free of company values.
// Probes: `gh --version`, `gh auth status`, `gh repo view <configured repo>`; the MCP `initialize`, `tools/list`,
// `confluence_search` (one harmless query; Jira is REST now and has no MCP boundary); one `vscode.lm` call with a fixed tiny prompt.
// No probe writes anything: `gh` goes through an allow-list guard (never a deny-list), the MCP tools are named here.
// vscode-free: the VS Code command (register.ts) supplies the real ports.

import { proveGithub } from '../wizard/githubStep.js';
import { initializeMcp } from '../wizard/atlassianStep.js';
import type { CommandRunner, CopilotPort, McpConnection } from '../wizard/ports.js';
import type { CommandResult } from '../wizard/types.js';
import { parseRepoRef } from '../repoRef.js';
import { SCHEMA_VERSION, type CommandInteraction, type Interaction, type LmInteraction, type McpInteraction, type Tape } from './format.js';
import { Scrubber, emptyKnown, findLeaks, type KnownValues } from './scrub.js';

/** The exact prompt the wizard's Copilot proof sends (copilotStep.ts); a recorded tape must answer the real client. */
export const LM_PROBE_PROMPT = 'J.O.B.S setup check — reply with "ok".';
export const CONFLUENCE_PROBE_QUERY = 'type = page order by lastmodified desc';
/** The only MCP requests record mode sends: lifecycle plus these two read tools. */
export const MCP_PROBE_TOOLS = ['confluence_search'] as const;
export const MCP_PROBE_METHODS = ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'] as const;

/** Allow-list of the `gh` argv shapes record mode may run. Anything else is refused, never run. */
export function isReadOnlyGh(argv: string[]): boolean {
  const [a, b] = argv;
  if (argv.length === 1 && a === '--version') return true;
  if (a === 'auth' && b === 'status') return argv.slice(2).every((x, i, all) => x === '--hostname' || all[i - 1] === '--hostname');
  if (a === 'repo' && b === 'view') return argv.length === 3 && !argv[2]!.startsWith('-');
  return false;
}

export class ReadOnlyViolation extends Error {}

/** Wraps the real runner: refuses anything off the allow-list and records every call it lets through. */
export class RecordingGhRunner implements CommandRunner {
  readonly interactions: CommandInteraction[] = [];
  constructor(private readonly inner: CommandRunner, private readonly now: () => number = Date.now) {}

  resolve = (name: string) => (this.inner.resolve ? this.inner.resolve(name) : Promise.resolve({ name }));

  async run(command: string, args: string[], opts?: { env?: Record<string, string>; cwd?: string }): Promise<CommandResult> {
    if (command !== 'gh' || !isReadOnlyGh(args)) throw new ReadOnlyViolation(`record mode refuses '${command} ${args.join(' ')}': not on the read-only probe list`);
    const started = this.now();
    const result = await this.inner.run(command, args, opts);
    const env = opts?.env && Object.keys(opts.env).length > 0 ? { ...opts.env } : undefined;
    this.interactions.push({
      kind: 'interaction',
      id: `${this.interactions.length + 1}-${args.slice(0, 2).join('-').replace(/^-+/, '')}`,
      request: { argv: [...args], ...(env ? { env } : {}) },
      response: { stdout: result.stdout, stderr: result.stderr, exitCode: result.code },
      timingMs: this.now() - started,
    });
    return result;
  }
}

/** What crosses the MCP pipe, in order, as the raw bytes seen on each side. */
export type TranscriptEvent = { dir: 'out' | 'in'; line: string; at: number } | { dir: 'err'; line: string; at: number };

/** Pairs each client line with the server line carrying its id; unsolicited server lines become their own interaction. */
export function pairTranscript(events: TranscriptEvent[]): McpInteraction[] {
  const out: McpInteraction[] = [];
  const answered = new Set<number>();
  const ins = events.map((e, i) => ({ e, i })).filter((x) => x.e.dir === 'in');
  const idOf = (line: string): string | number | undefined => {
    try {
      return (JSON.parse(line) as { id?: string | number }).id;
    } catch {
      return undefined;
    }
  };
  const stderr = events.filter((e) => e.dir === 'err').map((e) => e.line).join('');
  for (const e of events) {
    if (e.dir !== 'out') continue;
    const id = idOf(e.line);
    const reply = id === undefined ? undefined : ins.find((x) => !answered.has(x.i) && idOf(x.e.line) === id);
    if (reply) answered.add(reply.i);
    out.push({
      kind: 'interaction',
      id: `${out.length + 1}-${(JSON.parse(e.line) as { method?: string }).method ?? 'message'}`.replace(/\//g, '-'),
      request: { raw: e.line },
      response: { raw: reply?.e.line ?? '', ...(out.length === 0 && stderr ? { stderr } : {}) },
      timingMs: reply ? Math.max(0, reply.e.at - e.at) : 0,
    });
  }
  for (const x of ins) {
    if (answered.has(x.i)) continue;
    out.push({ kind: 'interaction', id: `${out.length + 1}-unsolicited`, request: { raw: '' }, response: { raw: x.e.line }, timingMs: 0, note: 'a server line that answers no request' });
  }
  return out;
}

export interface McpRecordingSession {
  connection: McpConnection;
  transcript(): TranscriptEvent[];
}

export interface ProbeDeps {
  runner: CommandRunner;
  /** The configured repo (`jobs.repo`), any form `parseRepoRef` reads; omitted means gh reads the workspace remote. */
  repo?: string;
  /** Opens the MCP server through a tee that keeps the raw bytes. Omitted: the MCP probes are skipped, with the reason. */
  openMcp?: () => Promise<McpRecordingSession>;
  copilot?: CopilotPort;
  now?: () => number;
  platform?: string;
  /** Values the scrubber must hide that the caller already knows (site URLs' hosts, the token, typed company words). */
  known?: Partial<KnownValues>;
  recordedAt?: string;
  vscodeVersion?: string;
}

export interface ProbeResult {
  tapes: Tape[];
  skipped: { boundary: string; reason: string }[];
  /** The scrubbed JSONL, ready to review and save. */
  text: string;
  report: Record<string, number>;
  /** Classes still present in `text` after scrubbing; the save is refused unless this is empty. */
  leaks: Record<string, number>;
  known: KnownValues;
}

const header = (boundary: Tape['header']['boundary'], tool: string, toolVersion: string, deps: ProbeDeps): Tape['header'] => ({
  kind: 'header', schema: SCHEMA_VERSION, boundary, tool, toolVersion, provenance: 'recorded', sources: [], recordedAt: deps.recordedAt, platform: deps.platform,
});

/** Runs the fixed probe set and returns the scrubbed contract file. Every probe is independent: one that cannot run
 * is reported in `skipped` and the rest still record. */
export async function recordContracts(deps: ProbeDeps): Promise<ProbeResult> {
  const now = deps.now ?? Date.now;
  const raw: Tape[] = [];
  const skipped: { boundary: string; reason: string }[] = [];

  // gh: version, then the exact calls the wizard's GitHub proof makes (auth status, repo view).
  try {
    const gh = new RecordingGhRunner(deps.runner, now);
    const ver = await gh.run('gh', ['--version']);
    await proveGithub(gh, deps.repo);
    const m = /gh version (\S+)/.exec(ver.stdout);
    raw.push({ header: header('gh', 'gh', m?.[1] ?? 'unknown', deps), interactions: gh.interactions });
  } catch (err) {
    skipped.push({ boundary: 'gh', reason: err instanceof Error ? err.message : String(err) });
  }

  // MCP: through the tee, so the file holds the server's bytes.
  if (deps.openMcp) {
    let session: McpRecordingSession | undefined;
    try {
      session = await deps.openMcp();
      await initializeMcp(session.connection);
      await session.connection.call('tools/list', {});

      await session.connection.call('tools/call', { name: 'confluence_search', arguments: { query: CONFLUENCE_PROBE_QUERY, limit: 1 } }).catch(() => undefined);
      const interactions = pairTranscript(session.transcript());
      let version = 'unknown';
      try {
        const init = interactions.find((i) => i.id.endsWith('-initialize'));
        version = (JSON.parse(init!.response.raw) as { result: { serverInfo: { version: string } } }).result.serverInfo.version;
      } catch {
        // keep 'unknown'
      }
      raw.push({ header: header('mcp-atlassian', 'mcp-atlassian (uvx)', version, deps), interactions });
    } catch (err) {
      skipped.push({ boundary: 'mcp-atlassian', reason: err instanceof Error ? err.message : String(err) });
    } finally {
      session?.connection.close();
    }
  } else {
    skipped.push({ boundary: 'mcp-atlassian', reason: 'the Atlassian connection is not set up (run the setup wizard first)' });
  }

  // vscode.lm: list the models, one tiny request.
  if (deps.copilot) {
    const interactions: LmInteraction[] = [];
    try {
      let t = now();
      const models = await deps.copilot.listModels();
      interactions.push({ kind: 'interaction', id: '1-list-models', request: { op: 'listModels' }, response: { models: models.map((m) => ({ id: m.id, name: m.name })) }, timingMs: now() - t });
      t = now();
      try {
        const reply = await deps.copilot.testRequest(LM_PROBE_PROMPT);
        interactions.push({ kind: 'interaction', id: '2-send-request', request: { op: 'sendRequest', prompt: LM_PROBE_PROMPT }, response: { text: reply.text }, timingMs: now() - t });
      } catch (err) {
        interactions.push({ kind: 'interaction', id: '2-send-request', request: { op: 'sendRequest', prompt: LM_PROBE_PROMPT }, response: { error: err instanceof Error ? err.message : String(err) }, timingMs: now() - t });
      }
      raw.push({ header: header('copilot-lm', 'vscode.lm', deps.vscodeVersion ?? 'unknown', deps), interactions });
    } catch (err) {
      skipped.push({ boundary: 'copilot-lm', reason: err instanceof Error ? err.message : String(err) });
    }
  } else {
    skipped.push({ boundary: 'copilot-lm', reason: 'no Copilot port' });
  }

  return finish(raw, skipped, deps);
}

/** Scrub a set of raw tapes (also used by tests with planted values) and check the result. */
export function finish(raw: Tape[], skipped: { boundary: string; reason: string }[], deps: Pick<ProbeDeps, 'repo' | 'known'>): ProbeResult {
  const known: KnownValues = { ...emptyKnown(), ...Object.fromEntries(Object.entries(deps.known ?? {}).map(([k, v]) => [k, [...(v ?? [])]])) } as KnownValues;
  const ref = deps.repo ? parseRepoRef(deps.repo) : undefined;
  const scrubber = new Scrubber(known);
  if (ref) {
    if (ref.explicitHost) scrubber.addKnown('hosts', ref.host);
    scrubber.addKnown('orgs', ref.owner);
    scrubber.addKnown('repos', ref.repo);
  }
  // First pass reads (learns hosts and account names from gh's own words); second pass writes.
  for (const t of raw) {
    for (const i of t.interactions) {
      const c = i as CommandInteraction;
      if (t.header.boundary === 'gh') scrubber.learn(`${c.response.stdout}\n${c.response.stderr}`);
    }
  }
  const tapes: Tape[] = raw.map((t) => ({ header: { ...t.header }, interactions: t.interactions.map((i) => scrubInteraction(t.header.boundary, i, scrubber)) }));
  for (const t of tapes) t.header.scrubReport = undefined;
  const report = scrubber.report();
  for (const t of tapes) t.header.scrubReport = report;
  const text = tapes.map((t) => [t.header, ...t.interactions].map((o) => JSON.stringify(o)).join('\n') + '\n').join('');
  const skippedScrubbed = skipped.map((s) => ({ boundary: s.boundary, reason: scrubber.scrub(s.reason) }));
  return { tapes, skipped: skippedScrubbed, text, report, leaks: findLeaks(text, known), known };
}

function scrubInteraction(boundary: Tape['header']['boundary'], i: Interaction, s: Scrubber): Interaction {
  if (boundary === 'gh') {
    const c = i as CommandInteraction;
    return {
      ...c,
      request: { argv: c.request.argv.map((a) => s.scrub(a)), ...(c.request.env ? { env: Object.fromEntries(Object.entries(c.request.env).map(([k, v]) => [k, s.scrub(v)])) } : {}) },
      response: { stdout: s.scrub(c.response.stdout), stderr: s.scrub(c.response.stderr), exitCode: c.response.exitCode },
    };
  }
  if (boundary === 'mcp-atlassian') {
    const m = i as McpInteraction;
    return { ...m, request: { raw: neutralClientVersion(scrubRpcLine(m.request.raw, s, false)) }, response: { raw: scrubRpcLine(m.response.raw, s, true), ...(m.response.stderr ? { stderr: s.scrub(m.response.stderr) } : {}) } };
  }
  const l = i as LmInteraction;
  return {
    ...l,
    request: l.request.op === 'sendRequest' ? { op: 'sendRequest', prompt: l.request.prompt } : l.request,
    response: { ...(l.response.models ? { models: l.response.models.map((x) => ({ ...x, id: s.scrub(x.id), name: s.scrub(x.name) })) } : {}), ...(l.response.text !== undefined ? { text: s.scrub(l.response.text) } : {}), ...(l.response.error ? { error: s.scrub(l.response.error) } : {}) },
  };
}

/** The placeholder a recorded `initialize` carries for J.O.B.S's own release version (replay ignores that field). */
export const NEUTRAL_CLIENT_VERSION = '0.0.0';

/** Strips J.O.B.S's own release version from a recorded `initialize` request, so a version bump never touches a contract. */
export function neutralClientVersion(raw: string): string {
  if (!raw) return raw;
  try {
    const msg = JSON.parse(raw.replace(/\r?\n$/, '')) as { method?: string; params?: { clientInfo?: { version?: unknown } } };
    if (msg.method === 'initialize' && msg.params?.clientInfo && 'version' in msg.params.clientInfo) {
      msg.params.clientInfo.version = NEUTRAL_CLIENT_VERSION;
      return JSON.stringify(msg) + '\n';
    }
  } catch {
    // not JSON: leave it to the scrubber
  }
  return raw;
}

/** One JSON-RPC line. A response's `tools/call` content text goes through the structural scrub; everything else
 * through the string scrub, applied to the JSON text so the line stays one line and valid. */
function scrubRpcLine(raw: string, s: Scrubber, isResponse: boolean): string {
  if (!raw) return raw;
  const body = raw.replace(/\r?\n$/, '');
  try {
    const msg = JSON.parse(body) as { result?: { content?: { type?: string; text?: string }[]; [k: string]: unknown } };
    if (isResponse && Array.isArray(msg.result?.content)) {
      for (const c of msg.result!.content!) if (typeof c.text === 'string') c.text = s.scrubToolText(c.text);
      return JSON.stringify(msg) + '\n';
    }
  } catch {
    return s.scrub(body) + '\n';
  }
  return s.scrub(body) + '\n';
}
