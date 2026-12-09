// The AWS CLI's process, for the editor (`vscode`-free). No shell: `execFile` with the arguments as a list, a time limit and a size cap.
// The program is found like gh and uv (wizard/toolResolver.ts: PATH, a fresh PATH, the usual install folders), or taken as the absolute path
// the person set in `jobs.aws.cliPath`.

import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { resolveTool } from '../wizard/toolResolver.js';
import type { AwsExec } from './cli.js';

const NOT_THERE = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

export const nodeAwsExec: AwsExec = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(file, [...args], { env: { ...process.env, ...opts.env }, ...(opts.cwd ? { cwd: opts.cwd } : {}), timeout: opts.timeoutMs, maxBuffer: opts.maxBytes, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ code: 1, stdout: '', stderr: '', overflow: true });
      if (e.killed && e.signal) return resolve({ code: 124, stdout: '', stderr: '', timedOut: true });
      if (typeof e.code === 'number') return resolve({ code: e.code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      if (typeof e.code === 'string' && NOT_THERE.has(e.code)) return resolve({ code: 127, stdout: '', stderr: e.message, notFound: true });
      resolve({ code: 1, stdout: String(stdout ?? ''), stderr: e.message });
    });
  });

const found = new Map<string, string>();

/** An absolute path is taken as it is; a bare name is looked for (a hit is kept for the session, a miss is looked for again). Undefined: not installed. */
export async function resolveAws(name: string): Promise<string | undefined> {
  if (path.isAbsolute(name)) return name;
  const known = found.get(name);
  if (known) return known;
  const hit = (await resolveTool(name)).path;
  if (hit) found.set(name, hit);
  return hit;
}
