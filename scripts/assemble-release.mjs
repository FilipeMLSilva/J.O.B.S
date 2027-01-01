#!/usr/bin/env node
// scripts/assemble-release.mjs --bin-dir DIR
//
// The CI release path. scripts/package.mjs builds both sidecars on one machine (a Windows host cross-compiling
// the Mac one); on GitHub each sidecar is built NATIVELY on its own runner, and this script assembles the one
// universal VSIX from those binaries:
//
//   DIR/win32-x64/jobs-core.exe       built on windows-latest
//   DIR/win32-x64/jobs-helper.exe     the same (2.6.0 and later)
//   DIR/darwin-arm64/jobs-core        built on macos-latest (Apple silicon)
//
// It then runs the same steps as package.mjs from there: bundled docs, the extension bundle, the staged source,
// `vsce package`, the sha256 file, and the package contents test. Output: dist/jobs-<version>.vsix and .sha256.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageSource } from './stage-source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(EXT, 'source');
const WIN = process.platform === 'win32';
// the public publisher id is the repository owner's account name, lower-cased (set by GitHub Actions, or pass --publisher)
const pi = process.argv.indexOf('--publisher');
const PUBLISHER = (pi >= 0 ? process.argv[pi + 1] : process.env.GITHUB_REPOSITORY_OWNER ?? '').toLowerCase();
const BINARIES = [
  ['win32-x64', 'jobs-core.exe'],
  // On Windows a second small program rides beside it (tokens, notices, the flows' start at sign-in)
  ...(fs.existsSync(path.join(ROOT, 'jobs-helper')) ? [['win32-x64', 'jobs-helper.exe']] : []),
  ['darwin-arm64', 'jobs-core'],
];

const log = (m) => console.log(`[assemble] ${m}`);
function fail(m) {
  console.error(`[assemble] ERROR: ${m}`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  log(`running: ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, shell: WIN, ...opts });
  if (r.error) fail(`failed to spawn ${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} exited with ${r.status}`);
}

const i = process.argv.indexOf('--bin-dir');
if (i < 0 || !process.argv[i + 1]) fail('usage: node scripts/assemble-release.mjs --bin-dir DIR');
const binDir = path.resolve(process.argv[i + 1]);

const pkg = JSON.parse(fs.readFileSync(path.join(EXT, 'package.json'), 'utf8'));
if (!PUBLISHER || pkg.publisher !== PUBLISHER) fail(`extension/package.json publisher is ${JSON.stringify(pkg.publisher)}, expected "${PUBLISHER}"`);

fs.rmSync(path.join(EXT, 'bin'), { recursive: true, force: true });
fs.rmSync(STAGE, { recursive: true, force: true });
for (const [target, name] of BINARIES) {
  const src = path.join(binDir, target, name);
  if (!fs.existsSync(src)) fail(`missing built sidecar ${src}`);
  const dest = path.join(EXT, 'bin', target, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  if (!name.endsWith('.exe')) fs.chmodSync(dest, 0o755);
  log(`bundled ${target}/${name} (${fs.statSync(dest).size} bytes)`);
}

run('node', [path.join('scripts', 'sync-docs.mjs')], { cwd: EXT });
run('npm', ['run', 'build'], { cwd: EXT });
const staged = stageSource(STAGE);
log(`staged source/ for the VSIX: ${staged.files} files`);

fs.mkdirSync(DIST, { recursive: true });
const out = path.join(DIST, `jobs-${pkg.version}.vsix`);
const vsce = path.join(EXT, 'node_modules', '.bin', WIN ? 'vsce.cmd' : 'vsce');
if (!fs.existsSync(vsce)) fail('@vscode/vsce is not installed (npm ci in extension/ first)');
try {
  run(vsce, ['package', '--allow-missing-repository', '--out', out], { cwd: EXT });
} finally {
  fs.rmSync(STAGE, { recursive: true, force: true });
}
if (!fs.existsSync(out)) fail(`vsce reported success but ${out} does not exist`);

const hash = createHash('sha256').update(fs.readFileSync(out)).digest('hex');
fs.writeFileSync(`${out}.sha256`, `${hash}  ${path.basename(out)}${os.EOL === '\r\n' ? '\n' : os.EOL}`);

run('node', ['--import', 'tsx', '--test', path.join('src', 'packaging', 'vsix.test.ts')], {
  cwd: EXT,
  env: { ...process.env, JOBS_VSIX: out },
});
log(`vsix:   ${out} (${fs.statSync(out).size} bytes)`);
log(`sha256: ${hash}`);
