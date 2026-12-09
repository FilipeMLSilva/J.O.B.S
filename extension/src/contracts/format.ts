// The recorded-contract format (Batch FO, "Recorded contracts"). One JSONL file holds one or more tapes. A tape is a
// header line followed by interaction lines, one JSON object per line:
//
//   {"kind":"header","schema":1,"boundary":"gh","tool":"gh","toolVersion":"2.40.0","provenance":"spec","sources":[...]}
//   {"kind":"interaction","id":"...","request":{...},"response":{...},"timingMs":12}
//
// Every boundary keeps the BYTES the far end really produced: a command's stdout/stderr/exit code, and an MCP server's
// JSON-RPC lines as raw strings (so the framing is checked, not just the parsed shape). `provenance` says where the
// data came from: "spec" (seeded from a primary source, until a real recording exists) or "recorded" (captured at work,
// scrubbed as it was written). vscode-free: nothing here imports `vscode` or spawns anything.

export const SCHEMA_VERSION = 1;
export const BOUNDARIES = ['gh', 'mcp-atlassian', 'copilot-lm'] as const;
export type Boundary = (typeof BOUNDARIES)[number];
export type Provenance = 'spec' | 'recorded';

export interface TapeHeader {
  kind: 'header';
  schema: number;
  boundary: Boundary;
  tool: string;
  toolVersion: string;
  provenance: Provenance;
  /** Primary sources a "spec" tape was written from (URLs). */
  sources: string[];
  recordedAt?: string;
  platform?: string;
  /** Counts per placeholder class from the scrub, never the originals. */
  scrubReport?: Record<string, number>;
}

interface InteractionBase {
  kind: 'interaction';
  id: string;
  timingMs: number;
  note?: string;
}

/** A CLI call. An `argv` element of exactly `*` matches any one argument (a generated issue body, say). */
export interface CommandInteraction extends InteractionBase {
  request: { argv: string[]; stdin?: string; env?: Record<string, string> };
  response: { stdout: string; stderr: string; exitCode: number };
}

/** One JSON-RPC message the client wrote (`raw`, with its newline) and the bytes the server wrote back. A notification
 * has `response.raw` of "". `request.raw` of "" is an unsolicited server line (a server banner, say). */
export interface McpInteraction extends InteractionBase {
  request: { raw: string };
  response: { raw: string; stderr?: string };
}

export type LmRequest = { op: 'listModels' } | { op: 'sendRequest'; prompt: string };
export interface LmInteraction extends InteractionBase {
  request: LmRequest;
  response: { models?: { id: string; name: string; vendor?: string; family?: string }[]; text?: string; error?: string };
}

export type Interaction = CommandInteraction | McpInteraction | LmInteraction;

export interface Tape {
  header: TapeHeader;
  interactions: Interaction[];
}

export function serializeTape(tape: Tape): string {
  return [tape.header, ...tape.interactions].map((o) => JSON.stringify(o)).join('\n') + '\n';
}

export function serializeTapes(tapes: Tape[]): string {
  return tapes.map(serializeTape).join('');
}

/** Parses a file holding any number of tapes; throws with the line number on anything malformed. */
export function parseTapes(text: string, label = 'contract'): Tape[] {
  const tapes: Tape[] = [];
  let current: Tape | undefined;
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let obj: { kind?: string };
    try {
      obj = JSON.parse(line) as { kind?: string };
    } catch {
      throw new Error(`${label}:${i + 1}: not valid JSON`);
    }
    if (obj.kind === 'header') {
      current = { header: obj as TapeHeader, interactions: [] };
      tapes.push(current);
    } else if (obj.kind === 'interaction' && current) {
      current.interactions.push(obj as Interaction);
    } else {
      throw new Error(`${label}:${i + 1}: expected a header line first, then interaction lines`);
    }
  });
  return tapes;
}

const hasNewlineInside = (raw: string): boolean => raw.replace(/\n$/, '').includes('\n') || raw.includes('\r');

/** Structural problems with a tape; an empty list means it is well formed. The MCP rules are the stdio transport's:
 * one JSON-RPC message per line, no embedded newline, nothing else on stdout. */
export function validateTape(tape: Tape): string[] {
  const problems: string[] = [];
  const h = tape.header;
  if (h.schema !== SCHEMA_VERSION) problems.push(`schema ${String(h.schema)} is not ${SCHEMA_VERSION}`);
  if (!BOUNDARIES.includes(h.boundary)) problems.push(`unknown boundary '${String(h.boundary)}'`);
  if (h.provenance !== 'spec' && h.provenance !== 'recorded') problems.push(`provenance must be "spec" or "recorded"`);
  if (!h.toolVersion) problems.push('toolVersion is missing');
  if (h.provenance === 'spec' && (!h.sources || h.sources.length === 0)) problems.push('a "spec" tape must cite its sources');
  if (tape.interactions.length === 0) problems.push('no interactions');
  const ids = new Set<string>();
  for (const it of tape.interactions) {
    if (ids.has(it.id)) problems.push(`duplicate interaction id '${it.id}'`);
    ids.add(it.id);
    if (typeof it.timingMs !== 'number') problems.push(`${it.id}: timingMs is missing`);
    if (h.boundary === 'mcp-atlassian') {
      const m = it as McpInteraction;
      for (const [side, raw] of [['request', m.request?.raw], ['response', m.response?.raw]] as const) {
        if (raw === undefined) {
          problems.push(`${it.id}: ${side}.raw is missing`);
        } else if (raw !== '') {
          if (/^Content-Length:/i.test(raw)) problems.push(`${it.id}: ${side} uses Content-Length framing; MCP stdio is newline-delimited`);
          else if (!raw.endsWith('\n') || hasNewlineInside(raw)) problems.push(`${it.id}: ${side} must be exactly one line ending in a newline`);
          else {
            try {
              const msg = JSON.parse(raw) as { jsonrpc?: string };
              if (msg.jsonrpc !== '2.0') problems.push(`${it.id}: ${side} is not a JSON-RPC 2.0 message`);
            } catch {
              problems.push(`${it.id}: ${side} is not JSON (stdout must carry only MCP messages)`);
            }
          }
        }
      }
    } else if (h.boundary === 'gh') {
      const c = it as CommandInteraction;
      if (!Array.isArray(c.request?.argv)) problems.push(`${it.id}: request.argv is missing`);
      if (typeof c.response?.exitCode !== 'number') problems.push(`${it.id}: response.exitCode is missing`);
    } else if (h.boundary === 'copilot-lm') {
      const l = it as LmInteraction;
      if (l.request?.op !== 'listModels' && l.request?.op !== 'sendRequest') problems.push(`${it.id}: request.op is missing`);
    }
  }
  return problems;
}
