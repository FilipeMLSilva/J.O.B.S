#!/usr/bin/env node
// Replay MCP server: serves the RECORDED bytes of a contract tape (contracts/*.jsonl, boundary "mcp-atlassian") over
// the real MCP stdio transport, and fails loudly on anything the tape has no recording for. Unlike server.mjs (fixtures
// we wrote), nothing here is invented: the answer to a request is the byte string the real server (or, for a "spec"
// tape, the specification's own example) wrote.
//
//   MCP_CONTRACT_FILE   path of the .jsonl tape (required)
//   MCP_CONTRACT_TAPE   which tape in the file, by boundary (default "mcp-atlassian")
//   MCP_REPLAY_TIMING=1 wait each interaction's recorded timingMs before answering
//
// Exit codes: 2 = the client broke the transport (Content-Length framing, non-JSON line), 3 = a request with no
// recording. The reason goes to stderr (which MCP reserves for logging), never to stdout.
import * as fs from 'node:fs';

const file = process.env.MCP_CONTRACT_FILE;
if (!file) {
  process.stderr.write('replay-server: MCP_CONTRACT_FILE is not set\n');
  process.exit(4);
}
const boundary = process.env.MCP_CONTRACT_TAPE || 'mcp-atlassian';
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
const interactions = [];
let inTape = false;
for (const l of lines) {
  const o = JSON.parse(l);
  if (o.kind === 'header') inTape = o.boundary === boundary;
  else if (inTape && o.kind === 'interaction' && o.request.raw) interactions.push(o);
}

const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
const keyOf = (msg) => {
  const { id, ...rest } = msg; // ids are the client's own counter: they are echoed, not matched
  // clientInfo.version is J.O.B.S's own release version: a version bump must never touch a contract, so it is not
  // matched (clientInfo.name and everything else stay strict). Both the recorded and the live request pass through here.
  const ci = rest.params && rest.params.clientInfo;
  if (rest.method === 'initialize' && ci && typeof ci === 'object' && 'version' in ci) {
    rest.params = { ...rest.params, clientInfo: { ...ci, version: '<client-version>' } };
  }
  return canon(rest);
};
const table = new Map();
for (const it of interactions) table.set(keyOf(JSON.parse(it.request.raw)), it);

function violation(code, text) {
  process.stderr.write(`contract violation: ${text}\n`);
  process.exit(code);
}

let buffer = '';
let queue = Promise.resolve();
function answer(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return violation(2, `a non-JSON line on stdin (MCP stdio is newline-delimited JSON-RPC): ${line.slice(0, 80)}`);
  }
  const hit = table.get(keyOf(msg));
  if (!hit) return violation(3, `no recording for request: ${JSON.stringify({ method: msg.method, name: msg.params?.name })}`);
  if (process.env.MCP_REPLAY_TIMING === '1' && hit.timingMs > 0) queue = queue.then(() => new Promise((r) => setTimeout(r, hit.timingMs)));
  queue = queue.then(() => {
    if (hit.response.stderr) process.stderr.write(hit.response.stderr);
    if (hit.response.raw && msg.id !== undefined) {
      // The recorded bytes, with only the id echoed back to this client's own number.
      process.stdout.write(hit.response.raw.replace(/"id":\s*(?:\d+|"[^"]*")/, `"id":${JSON.stringify(msg.id)}`));
    }
  });
}

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  if (/^Content-Length:/i.test(buffer)) return violation(2, 'Content-Length framing on stdin; MCP stdio is newline-delimited, one JSON-RPC message per line');
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl === -1) return;
    const line = buffer.slice(0, nl).replace(/\r$/, '');
    buffer = buffer.slice(nl + 1);
    if (line.trim()) answer(line);
  }
});
process.stdin.on('end', () => queue.then(() => process.exit(0)));
