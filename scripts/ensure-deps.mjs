#!/usr/bin/env node
// Fresh-checkout guard for `jobs verify`: installs node dependencies in extension/ and
// headless/ when their node_modules is missing (npm ci where a lockfile exists), then the pinned
// headless browser the UI gate measures with (extension/.cache/browsers, one-time download).
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

export function ensureDeps(dirs = ['extension', 'headless']) {
  for (const dir of dirs) {
    const cwd = path.join(ROOT, dir);
    if (!fs.existsSync(path.join(cwd, 'package.json')) || fs.existsSync(path.join(cwd, 'node_modules'))) continue;
    const cmd = fs.existsSync(path.join(cwd, 'package-lock.json')) ? 'ci' : 'install';
    console.log(`[deps] ${dir}/node_modules missing: npm ${cmd}`);
    const r = spawnSync(npm, [cmd], { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status !== 0) {
      console.error(`[deps] npm ${cmd} failed in ${dir}`);
      process.exit(r.status ?? 1);
    }
  }
  const br = spawnSync(process.execPath, [path.join(ROOT, 'extension', 'scripts', 'install-browser.mjs')], { cwd: path.join(ROOT, 'extension'), stdio: 'inherit' });
  if (br.status !== 0) process.exit(br.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) ensureDeps();
