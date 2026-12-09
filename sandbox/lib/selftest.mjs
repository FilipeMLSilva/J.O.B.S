// Helpers for the stand-ins' own tests: run a stand-in with a throwaway journal, state dir and model file.
import { spawnSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../../scripts/test-tmp-sweep.mjs'; // temp dirs the stand-in tests make are removed when the test process exits
import { readJournal } from './journal.mjs';

export const SANDBOX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-sbx-test-'));
  return { dir, journal: path.join(dir, 'journal.jsonl'), state: path.join(dir, 'state') };
}

export function runScript(script, args, { input = '', env = {}, cwd, s = scratch() } = {}) {
  const r = spawnSync(process.execPath, [path.join(SANDBOX, script), ...args], {
    input,
    cwd: cwd ?? s.dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, JOBS_SANDBOX_JOURNAL: s.journal, JOBS_SANDBOX_STATE: s.state, ...env },
  });
  return { ...r, journal: readJournal(s.journal), s };
}

/** Speak newline-delimited JSON-RPC to the MCP server; returns the responses by id. */
export async function mcpSession(env, requests) {
  const s = scratch();
  const child = spawn(process.execPath, [path.join(SANDBOX, 'servers', 'jira-dc.mjs')], {
    env: { ...process.env, JOBS_SANDBOX_JOURNAL: s.journal, JIRA_PERSONAL_TOKEN: '', CONFLUENCE_PERSONAL_TOKEN: '', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const responses = new Map();
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) {
        const m = JSON.parse(line);
        responses.set(m.id, m);
      }
    }
  });
  let id = 0;
  for (const [method, params] of requests) {
    const mine = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n');
    for (let n = 0; n < 300 && !responses.has(mine); n++) await new Promise((r) => setTimeout(r, 10));
  }
  child.stdin.end();
  await new Promise((r) => child.on('close', r));
  return { responses, journal: readJournal(s.journal), s };
}
