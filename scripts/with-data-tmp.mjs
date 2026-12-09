#!/usr/bin/env node
// Runs a command with the temp root pointed at $JOBS_DATA_DIR/tmp (TMP, TEMP and TMPDIR, for that child only).
// JOBS_DATA_DIR unset: the command runs exactly as it would without this wrapper. The machine-wide TEMP is never touched.
//   node scripts/with-data-tmp.mjs <command> [args...]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function dataTmpEnv(env = process.env) {
  const data = (env.JOBS_DATA_DIR ?? '').trim();
  if (!data) return env;
  const tmp = path.join(path.resolve(data), 'tmp');
  try {
    fs.mkdirSync(tmp, { recursive: true });
  } catch {
    return env; // cannot create it: fall back to the normal temp root rather than fail the run
  }
  return { ...env, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [first, ...args] = process.argv.slice(2);
  const cmd = first === 'node' ? process.execPath : first;
  if (!first) {
    console.error('usage: with-data-tmp.mjs <command> [args...]');
    process.exit(2);
  }
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: dataTmpEnv(), windowsHide: true });
  if (r.error) {
    console.error(r.error.message);
    process.exit(1);
  }
  process.exit(r.status ?? (r.signal ? 1 : 0));
}
