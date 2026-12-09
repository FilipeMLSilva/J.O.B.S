#!/usr/bin/env node
// E5: packs the headless host and the linux-x64 jobs-core sidecar into ONE artifact a
// GitHub Actions runner can fetch from the repo itself (headless/workflows/README.md):
//
//   headless/dist/jobs-headless-linux-x64.tgz          the artifact
//   headless/dist/jobs-headless-linux-x64.tgz.sha256   its checksum (sha256sum -c format)
//   headless/dist/stage/                               the same files unpacked: copy it to <repo>/.jobs/ to vendor
//
// Inside the artifact:  jobs-headless (launcher), jobs.cjs (the bundled host, no node_modules, no npm),
//                       jobs-core (the linux-x64 sidecar), PACK.json (what it was made from)
//
// Usage:
//   node headless/scripts/pack.mjs                 build jobs-core for linux-x64, bundle, pack
//   node headless/scripts/pack.mjs --sidecar <p>   use an already built sidecar (any platform; for tests)
//   node headless/scripts/pack.mjs --out <dir>     write somewhere other than headless/dist
//   --skip-scan                                    tests only: do not scan the sidecar for this machine's paths (a debug build has them)
//
// Building jobs-core for linux-x64:
//   Linux x64 host     plain `cargo build --release`.
//   Other hosts        `cargo zigbuild --target x86_64-unknown-linux-gnu` (needs cargo-zigbuild, zig and
//                      `rustup target add x86_64-unknown-linux-gnu`).
//   Windows host       the same, plus the two space-in-path workarounds scripts/package.mjs documents for the
//                      darwin build: a space-free CARGO_TARGET_DIR (C:\jobs-target) and a space-free rustup
//                      home junction (C:\rustup-home) with the sysroot pinned to it. Both are additive.
// If the build cannot run, this exits 1 and says why; it never packs a sidecar for the wrong platform.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HEADLESS = path.resolve(here, '..');
const ROOT = path.resolve(HEADLESS, '..');
const TRIPLE = 'x86_64-unknown-linux-gnu';
const ARTIFACT = 'jobs-headless-linux-x64.tgz';

const LAUNCHER = `#!/bin/sh
# J.O.B.S headless launcher: \`jobs-headless run <behaviour> [args]\`.
# Output is cleaned before it reaches the log: control characters out, token-shaped text redacted, lines that
# start with "::" defused (they would be read as workflow commands), 60 KB cap. The exit code is the host's.
here=$(cd "$(dirname "$0")" && pwd)
: "\${JOBS_HEADLESS_SIDECAR:=$here/jobs-core}"
export JOBS_HEADLESS_SIDECAR
clean() {
  tr -d '\\000-\\010\\013\\014\\016-\\037\\177' |
    sed -E -e 's/^([[:space:]]*)::/\\1: :/' -e 's/(gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/[redacted]/g' |
    head -c 60000
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
node "$here/jobs.cjs" "$@" > "$tmp/out" 2> "$tmp/err"
code=$?
clean < "$tmp/out"
clean < "$tmp/err" >&2
exit $code
`;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(msg) {
  console.error(`pack: ${msg}`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32', cwd: ROOT, ...opts });
  if (r.status !== 0) fail(`${cmd} ${args.slice(0, 3).join(' ')} failed (exit ${r.status ?? r.signal})`);
}

function buildSidecar() {
  const env = { ...process.env };
  delete env.RUSTFLAGS;
  const home = os.homedir();
  const flags = [`--remap-path-prefix=${path.join(home, '.cargo')}=/cargo-home`, `--remap-path-prefix=${path.join(home, '.rustup')}=/rustup-home`, `--remap-path-prefix=${ROOT}=/jobs`];
  let targetDir = path.join(ROOT, 'target');
  if (process.platform === 'linux' && process.arch === 'x64') {
    env.CARGO_ENCODED_RUSTFLAGS = flags.join('\x1f');
    run('cargo', ['build', '--release', '--target', TRIPLE, '-p', 'jobs-core'], { env });
  } else {
    if (process.platform === 'win32') {
      const rustupAlias = process.env.JOBS_RUSTUP_HOME || 'C:\\rustup-home';
      const real = process.env.RUSTUP_HOME || path.join(home, '.rustup');
      if (!fs.existsSync(rustupAlias)) run('cmd', ['/c', 'mklink', '/J', rustupAlias, real]);
      const sysrootReal = spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8', shell: true }).stdout.trim();
      env.RUSTUP_HOME = rustupAlias;
      flags.push(`--remap-path-prefix=${rustupAlias}=/rustup-home`, `--sysroot=${path.join(rustupAlias, 'toolchains', path.basename(sysrootReal))}`);
      targetDir = process.env.JOBS_TARGET_DIR || 'C:\\jobs-target';
      fs.mkdirSync(targetDir, { recursive: true });
      env.CARGO_TARGET_DIR = targetDir;
    }
    env.CARGO_ENCODED_RUSTFLAGS = flags.join('\x1f');
    run('cargo', ['zigbuild', '--release', '--target', TRIPLE, '-p', 'jobs-core'], { env });
  }
  const built = path.join(targetDir, TRIPLE, 'release', 'jobs-core');
  if (!fs.existsSync(built)) fail(`the build finished but ${built} is not there`);
  return built;
}

const outDir = path.resolve(arg('--out') ?? path.join(HEADLESS, 'dist'));
const sidecar = arg('--sidecar') ? path.resolve(arg('--sidecar')) : buildSidecar();
if (!fs.existsSync(sidecar)) fail(`sidecar not found: ${sidecar}`);

const stage = path.join(outDir, 'stage');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

// The host, bundled: every extension/src module it imports is inlined, so the runner needs Node and nothing else.
const { build } = createRequire(path.join(ROOT, 'extension', 'package.json'))('esbuild');
await build({
  entryPoints: [path.join(HEADLESS, 'src', 'bundleEntry.ts')],
  outfile: path.join(stage, 'jobs.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  legalComments: 'none',
  define: { __JOBS_VERSION__: JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'package.json'), 'utf8')).version) }, // src/version.ts
  logLevel: 'warning',
});

fs.writeFileSync(path.join(stage, 'jobs-headless'), LAUNCHER, { mode: 0o755 });
fs.copyFileSync(sidecar, path.join(stage, 'jobs-core'));
fs.chmodSync(path.join(stage, 'jobs-core'), 0o755);
const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
fs.writeFileSync(
  path.join(stage, 'PACK.json'),
  JSON.stringify({ artifact: ARTIFACT, platform: 'linux-x64', needs: 'node >= 20 on PATH', sidecarSha256: sha(path.join(stage, 'jobs-core')), hostSha256: sha(path.join(stage, 'jobs.cjs')) }, null, 2) + '\n',
);

// Nothing from this lab's machine may ride along in a distributable.
for (const f of process.argv.includes('--skip-scan') ? ['jobs.cjs'] : ['jobs-core', 'jobs.cjs']) {
  const buf = fs.readFileSync(path.join(stage, f));
  for (const needle of ['C:\\Example Lab', 'Example User']) {
    if (buf.includes(Buffer.from(needle))) fail(`${f} contains '${needle}'; not packing`);
  }
}

const tgz = path.join(outDir, ARTIFACT);
fs.rmSync(tgz, { force: true });
const t = spawnSync('tar', ['-czf', ARTIFACT, '-C', 'stage', '.'], { cwd: outDir, stdio: 'inherit' });
if (t.status !== 0) fail('tar failed');
fs.writeFileSync(`${tgz}.sha256`, `${sha(tgz)}  ${ARTIFACT}\n`);
console.log(`packed ${tgz} (${(fs.statSync(tgz).size / 1024 / 1024).toFixed(1)} MB)`);
console.log(`vendor instead of releasing: copy ${stage} to <repo>/.jobs/`);
