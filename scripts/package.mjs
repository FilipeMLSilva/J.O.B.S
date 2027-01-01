#!/usr/bin/env node
// JOBS/scripts/package.mjs — milestone A4 (the design notes), packaging.
//
// Builds jobs-core in release mode, bundles the binaries into the extension,
// and produces a .vsix + .sha256 in JOBS/dist/.
//
// Usage:
//   node scripts/package.mjs                       (universal: every target below in one VSIX)
//   node scripts/package.mjs --target universal    (same)
//   node scripts/package.mjs --target win32-x64    (per-target VSIX, one binary)
//   node scripts/package.mjs --target darwin-arm64 [--zigcc-dir C:\zigcc]
//
// The universal VSIX is the distribution: it carries a sidecar for every
// target in TARGETS under bin/<target>/ and the extension picks the one for
// the machine it runs on (extension/src/sidecarCommand.ts).
//
// ---------------------------------------------------------------------------
// Cross-compile quirks (darwin-arm64 from this Windows lab). Two distinct
// bugs, both boiling down to "a space in a Windows path", both worked
// around here rather than depended on as hand-made files:
//
// 1. `cargo zigbuild` targeting aarch64-apple-darwin writes its per-target
//    linker .bat under the *current user's profile path*. On this machine
//    that path contains a space ("C:\Users\example-user"), and cmd.exe —
//    which a .bat linker is invoked through — splits an unquoted command on
//    the first space, so the generated linker script never runs. The fix is
//    a linker wrapper living at a space-free path instead (default
//    `C:\zigcc`, overridable with --zigcc-dir / JOBS_ZIGCC_DIR), which this
//    script (re)creates on every run, plus a plain `cargo build --target
//    aarch64-apple-darwin` (not `cargo zigbuild` directly) once that linker
//    is wired in via `CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER`. The wrapper
//    is a *compiled native binary* (zigcc-shim.rs, built with `rustc` on
//    every run), not a .bat — see bug 2 for why a .bat isn't good enough.
//
// 2. Once jobs-core's real link line (dozens of rlibs plus the sysroot,
//    much longer than the small probe crate's) is involved, the build fails
//    differently — even through the compiled-binary wrapper — with
//    "C:\AI: unrecognized file extension". Root cause, confirmed with a
//    minimal standalone repro: past a length threshold, rustc writes the
//    linker's arguments to a temp `@responsefile` instead of passing them
//    directly (its normal way of dodging Windows' own command-line length
//    limit), escaping any path containing a space with a backslash
//    (`the user\ Silva`, the standard Unix/Clang response-file convention).
//    `zig cc`'s response-file reader does not honor that escaping and
//    splits on the space anyway — reproduced directly against
//    `cargo-zigbuild.exe zig cc -- ... @file` with a one-line synthetic
//    response file, no rustc/cargo involved at all, so this is squarely a
//    zig/cargo-zigbuild bug, not anything specific to this repo. Every path
//    in that response file with a space in it trips this: the workspace
//    root (`C:\Example Lab\...`) and the rustup toolchain's own
//    sysroot (`C:\Users\example-user\.rustup\...`). Both are made
//    space-free for the duration of this one build only: `CARGO_TARGET_DIR`
//    is redirected to a plain space-free directory (default
//    `C:\jobs-target`, overridable with JOBS_TARGET_DIR), and the rustup
//    home is aliased through a space-free NTFS junction (default
//    `C:\rustup-home`, overridable with JOBS_RUSTUP_HOME) — see
//    ensureSpaceFreeRustupHome's comment. Neither moves, copies, or
//    modifies anything real; both are additive and fully reversible.
//
// On macOS/Linux hosts there is no such quirk: a native target builds with
// plain `cargo build`, and a cross target (e.g. building darwin-arm64 on an
// x86_64 Mac) uses `cargo zigbuild` directly.
// ---------------------------------------------------------------------------
//
// RESOLVED — previously a known package-scan failure, fixed architecturally:
//
// jobs-core used to statically link jobs-guard, whose job was to recognize
// this lab's identifying strings (`C:\Example Lab`, `Example User`,
// `.claude`) and secret-shaped prefixes. Those were ordinary Rust string
// constants, so they got compiled verbatim into jobs-core's own rodata —
// that was the only remaining source of package-scan failures against a
// packaged jobs-core binary (18-19 hits, all attributable to those two
// constant tables, confirmed by inspecting the exact byte offsets — an
// earlier, larger source, this lab's absolute paths leaking in via every
// dependency's own `file!()` panic locations plus jobs-core's former use of
// `env!("CARGO_MANIFEST_DIR")`, was already fixed by `--remap-path-prefix`
// below and by jobs-core/src/main.rs's workspace_root() runtime walk).
//
// The fix taken was architectural, not a build flag, exactly as flagged
// here previously: the lab-path list and the packaged-output scan now live
// only in `jobs-lint`, a dev-only crate/binary `jobs-core` never depends on
// and that never gets bundled — the sidecar only ever runs `jobs-core
// serve`. `jobs-guard` still exists, slimmed to a full-token-shape secret
// scanner with no lab paths in it, available for `jobs-core` to link once
// B1 wires up a runtime pre-PR scan, without reintroducing this failure.
// `runLint()` below now runs `jobs-lint`, not `jobs-core guard`, against
// the produced .vsix, and is expected to pass.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { goldenGateOrExit } from './golden-gate.mjs';
import { stageSource } from './stage-source.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const EXTENSION_DIR = path.join(ROOT, 'extension');
const DIST_DIR = path.join(ROOT, 'dist');

const UNIVERSAL = 'universal';

/** darwin-arm64 / win32-x64 -> { rustTriple, vscodeTarget, exe } */
const TARGETS = {
  'darwin-arm64': { rustTriple: 'aarch64-apple-darwin', vscodeTarget: 'darwin-arm64', exe: false },
  'win32-x64': { rustTriple: 'x86_64-pc-windows-msvc', vscodeTarget: 'win32-x64', exe: true },
};

function log(msg) {
  console.log(`[package] ${msg}`);
}

function fail(msg) {
  console.error(`[package] ERROR: ${msg}`);
  process.exitCode = 1;
  throw new Error(msg);
}

function parseArgs(argv) {
  const args = { target: undefined, zigccDir: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--target') args.target = argv[++i];
    else if (argv[i] === '--zigcc-dir') args.zigccDir = argv[++i];
  }
  return args;
}

function hostRustTriple() {
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc';
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  fail(`unsupported host platform: ${process.platform}`);
}

/** (Re)creates the space-free zig-cc linker wrapper this build depends on:
 * compiles scripts/zigcc-shim.rs with rustc into `<zigccDir>/zigcc-shim.exe`
 * every run, so the build never depends on a hand-made file surviving on
 * disk. See the block comment at the top of this file for why this is a
 * compiled native binary rather than a .bat. */
function ensureZigWrapper(zigccDir) {
  fs.mkdirSync(zigccDir, { recursive: true });
  const shimSrc = path.join(SCRIPT_DIR, 'zigcc-shim.rs');
  const shimExe = path.join(zigccDir, 'zigcc-shim.exe');
  run('rustc', ['--edition', '2021', '-O', shimSrc, '-o', shimExe], { cwd: SCRIPT_DIR });
  log(`(re)compiled linker wrapper at ${shimExe}`);
  return shimExe;
}

/** Wraps `s` in double quotes if it contains a space — needed because
 * spawnSync's shell:true mode (required on Windows to exec a .cmd shim like
 * npm or vsce) joins argv into one command line without quoting, so any
 * path containing a space (this lab's own root among them) would otherwise
 * be split apart by cmd.exe. */
function quoteForShell(s) {
  return /\s/.test(s) ? `"${s}"` : s;
}

/**
 * (Re)creates a space-free NTFS junction aliasing the real rustup home
 * (`~/.rustup`), and returns its path. This exists for the exact same
 * reason as ensureZigWrapper, one layer deeper: found empirically while
 * debugging the darwin-arm64 cross build (see the top-of-file comment) —
 * when rustc's linker command line is long enough, it writes the arguments
 * to an `@responsefile` instead of passing them directly (standard
 * behaviour to dodge Windows' own command-line length limit), using
 * backslash-escaped spaces for any path containing one (`the user\ Silva`).
 * `zig cc`'s response-file reader does not honor that escaping — confirmed
 * with a minimal, standalone repro (a response file with one
 * backslash-escaped-space path, fed directly to `cargo-zigbuild.exe zig cc
 * -- ... @file`, fails identically) — so it splits on the space anyway and
 * the link fails. That affects every path in the response file with a
 * space in it, and this lab's absolute paths have two: the workspace root
 * (handled by CARGO_TARGET_DIR below) and the rustup toolchain's own
 * sysroot, under `C:\Users\example-user\.rustup\...` (handled here). A
 * junction is a zero-copy, fully reversible alias — nothing about the real
 * toolchain installation is moved, duplicated, or modified.
 */
function ensureSpaceFreeRustupHome(aliasPath) {
  const realRustupHome = process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup');
  if (!fs.existsSync(aliasPath)) {
    fs.symlinkSync(realRustupHome, aliasPath, 'junction');
    log(`created rustup-home junction ${aliasPath} -> ${realRustupHome}`);
  } else {
    log(`rustup-home junction ${aliasPath} already exists`);
  }
  return aliasPath;
}

function run(cmd, args, opts = {}) {
  log(`running: ${cmd} ${args.join(' ')}`);
  const useShell = process.platform === 'win32';
  const result = spawnSync(
    useShell ? quoteForShell(cmd) : cmd,
    useShell ? args.map(quoteForShell) : args,
    {
      stdio: 'inherit',
      cwd: ROOT,
      shell: useShell,
      ...opts,
    },
  );
  if (result.error) fail(`failed to spawn ${cmd}: ${result.error.message}`);
  if (result.status !== 0) fail(`${cmd} ${args.join(' ')} exited with code ${result.status}`);
}

/**
 * `--remap-path-prefix` flags that strip this machine's absolute paths out
 * of compiler-generated path metadata (panic/track_caller locations, debug
 * info): the cargo registry source cache and the rustup toolchain dir
 * (where every dependency's own `file!()` panic locations point), plus the
 * workspace root itself. This is what a real release build needs regardless
 * of packaging. It cannot, and does not need to, touch jobs-guard's own
 * literal secret-shape pattern strings (see the top-of-file comment) —
 * those are ordinary program data, not path metadata, but jobs-core
 * doesn't statically link jobs-guard today anyway, so there's nothing of
 * jobs-guard's in the shipped binary for this to reach.
 *
 * Passed via `CARGO_ENCODED_RUSTFLAGS` (0x1F-joined), not plain `RUSTFLAGS`
 * (space-joined) — a plain, space-delimited RUSTFLAGS would itself get
 * split apart by cargo's own tokenizer on the space in "Example User",
 * the exact class of bug this whole script exists to route around.
 */
function remapPathPrefixFlags() {
  const home = os.homedir();
  const mappings = [
    [path.join(home, '.cargo'), '/cargo-home'],
    [path.join(home, '.rustup'), '/rustup-home'],
    [ROOT, '/jobs'],
  ];
  return mappings.map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
}

/** Where cargo puts a build here: the folder the environment names, else target/. Read from the same place as cargo does, or an older program left in target/ is packed instead. */
function cargoTargetDir() {
  return process.env.CARGO_TARGET_DIR ? path.resolve(ROOT, process.env.CARGO_TARGET_DIR) : path.join(ROOT, 'target');
}

function buildBinary(targetKey, opts) {
  const { rustTriple } = TARGETS[targetKey];
  const host = hostRustTriple();
  const env = { ...process.env };
  delete env.RUSTFLAGS;
  env.CARGO_ENCODED_RUSTFLAGS = remapPathPrefixFlags().join('\x1f');

  if (rustTriple === host) {
    log(`native build for ${rustTriple}`);
    run('cargo', ['build', '--release', '--target', rustTriple, '-p', 'jobs-core', ...(TARGETS[targetKey].exe ? ['-p', 'jobs-helper'] : [])], { env });
    return cargoTargetDir();
  } else if (process.platform === 'win32' && rustTriple === 'aarch64-apple-darwin') {
    const zigccDir = opts.zigccDir || process.env.JOBS_ZIGCC_DIR || 'C:\\zigcc';
    const linker = ensureZigWrapper(zigccDir);
    env.CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER = linker;

    // Both quirk workarounds below are additive and space-free-only — see
    // ensureSpaceFreeRustupHome's comment for why they're needed.
    const rustupAlias = ensureSpaceFreeRustupHome(opts.rustupHomeDir || process.env.JOBS_RUSTUP_HOME || 'C:\\rustup-home');
    env.RUSTUP_HOME = rustupAlias;
    // Newer rustc canonicalizes its sysroot through the junction, so the link
    // line still names the real (spaced) path. Pin the sysroot to the
    // space-free alias explicitly.
    const sysrootReal = spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8', shell: true }).stdout.trim();
    const sysrootAlias = path.join(rustupAlias, 'toolchains', path.basename(sysrootReal));
    env.CARGO_ENCODED_RUSTFLAGS += `\x1f--sysroot=${sysrootAlias}`;
    const targetDir = opts.targetDir || process.env.JOBS_TARGET_DIR || 'C:\\jobs-target';
    fs.mkdirSync(targetDir, { recursive: true });
    env.CARGO_TARGET_DIR = targetDir;

    log(`cross build for ${rustTriple} via zig-cc wrapper linker`);
    run('cargo', ['build', '--release', '--target', rustTriple, '-p', 'jobs-core'], { env });
    return targetDir;
  } else {
    // macOS/Linux host, cross target: cargo-zigbuild handles this directly,
    // no linker-wrapper quirk to work around outside this Windows lab.
    log(`cross build for ${rustTriple} via cargo zigbuild`);
    run('cargo', ['zigbuild', '--release', '--target', rustTriple, '-p', 'jobs-core', ...(TARGETS[targetKey].exe ? ['-p', 'jobs-helper'] : [])], { env });
    return cargoTargetDir();
  }
}

function builtBinaryPath(targetKey, targetDir) {
  const { rustTriple, exe } = TARGETS[targetKey];
  const name = exe ? 'jobs-core.exe' : 'jobs-core';
  return path.join(targetDir, rustTriple, 'release', name);
}

/** Wipe extension/bin/ entirely before bundling — otherwise a binary bundled
 * by an earlier run for a *different* platform (left over under its own
 * bin/<other-target>/ subfolder) silently rides along into this vsix too,
 * bloating it and shipping a binary nobody asked for. */
function cleanBundleDir() {
  fs.rmSync(path.join(EXTENSION_DIR, 'bin'), { recursive: true, force: true });
  fs.rmSync(SOURCE_STAGE, { recursive: true, force: true });
}

/** "Expose Everything": the J.O.B.S source rides in the VSIX as source/ (see scripts/stage-source.mjs).
 * It is staged here for the pack only and removed again afterwards. */
const SOURCE_STAGE = path.join(EXTENSION_DIR, 'source');
function stageSourceForVsix() {
  const r = stageSource(SOURCE_STAGE);
  log(`staged source/ for the VSIX: ${r.files} files (${r.rewritten.length} with lab paths rewritten)`);
}

function bundleBinary(targetKey, targetDir) {
  const src = builtBinaryPath(targetKey, targetDir);
  if (!fs.existsSync(src)) fail(`expected built binary at ${src}, not found`);

  const { exe } = TARGETS[targetKey];
  const destDir = path.join(EXTENSION_DIR, 'bin', targetKey);
  fs.mkdirSync(destDir, { recursive: true });
  const destName = exe ? 'jobs-core.exe' : 'jobs-core';
  const dest = path.join(destDir, destName);

  fs.copyFileSync(src, dest);
  if (!exe) fs.chmodSync(dest, 0o755);
  const size = fs.statSync(dest).size;
  log(`bundled ${dest} (${size} bytes)`);
  // On Windows a second small program rides beside it (tokens, notices, the flows' start at sign-in; jobs-helper/src/main.rs)
  if (exe) {
    const helper = path.join(path.dirname(src), 'jobs-helper.exe');
    if (!fs.existsSync(helper)) fail(`expected built binary at ${helper}, not found`);
    fs.copyFileSync(helper, path.join(destDir, 'jobs-helper.exe'));
  }
  return dest;
}

function ensureVsce() {
  const bin = path.join(EXTENSION_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'vsce.cmd' : 'vsce');
  if (fs.existsSync(bin)) return bin;

  log('@vscode/vsce not found locally; attempting npm install (devDependency)...');
  const result = spawnSync('npm', ['install', '--save-dev', '@vscode/vsce'], {
    cwd: EXTENSION_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0 || !fs.existsSync(bin)) {
    fail(
      'could not install @vscode/vsce (npm registry access may be blocked from this environment). ' +
        'Packaging cannot continue without it — install it manually (npm install --save-dev @vscode/vsce ' +
        'in JOBS/extension, or from an offline npm cache) and re-run this script.',
    );
  }
  return bin;
}

function buildExtensionBundle() {
  log('building extension TS bundle (npm run build)');
  // spawnSync with shell:true (not execFileSync) — on Windows, `npm` resolves
  // to `npm.cmd`, a shell script, which Node cannot exec directly.
  const result = spawnSync('npm', ['run', 'build'], {
    cwd: EXTENSION_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) fail(`failed to run npm build: ${result.error.message}`);
  if (result.status !== 0) fail(`npm run build exited with code ${result.status}`);
}

/** `targetKey` is a TARGETS key, or UNIVERSAL for the all-platform VSIX. */
function packageVsix(targetKey) {
  const universal = targetKey === UNIVERSAL;
  const pkg = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'package.json'), 'utf8'));
  const version = pkg.version;
  if (pkg.publisher !== 'filipemlsilva') fail(`extension/package.json publisher is ${JSON.stringify(pkg.publisher)}, expected "filipemlsilva"`);

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const vsixName = universal ? `jobs-${version}.vsix` : `jobs-${version}-${targetKey}.vsix`;
  const outPath = path.join(DIST_DIR, vsixName);

  const vsce = ensureVsce();
  const targetArgs = universal ? [] : ['--target', TARGETS[targetKey].vscodeTarget];
  run(vsce, ['package', ...targetArgs, '--allow-missing-repository', '--out', outPath], {
    cwd: EXTENSION_DIR,
  });

  if (!fs.existsSync(outPath)) fail(`vsce reported success but ${outPath} does not exist`);
  return outPath;
}

function writeChecksum(vsixPath) {
  const buf = fs.readFileSync(vsixPath);
  const hash = createHash('sha256').update(buf).digest('hex');
  const shaPath = `${vsixPath}.sha256`;
  fs.writeFileSync(shaPath, `${hash}  ${path.basename(vsixPath)}\n`);
  log(`sha256: ${hash}`);
  log(`wrote ${shaPath}`);
  return hash;
}

function runLint() {
  log('running jobs-lint against the workspace (covers the produced .vsix)');
  const result = spawnSync('cargo', ['run', '--quiet', '-p', 'jobs-lint'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  return result.status === 0;
}

function writeRunOnMacDoc() {
  const content = `# Running the J.O.B.S VSIX on the work Mac

1. Copy \`jobs-<version>-darwin-arm64.vsix\` to the Mac (AirDrop, USB, file share).
2. Verify it wasn't corrupted in transit — compare against the \`.sha256\`
   file shipped alongside it:
   \`\`\`
   shasum -a 256 jobs-*.vsix
   \`\`\`
3. Install it in VS Code:
   \`\`\`
   code --install-extension jobs-<version>-darwin-arm64.vsix
   \`\`\`
4. Open any folder, then run the command **"J.O.B.S: Show Status"** from the
   command palette (Cmd+Shift+P).

## What to report back

- Did the install succeed (\`code --list-extensions\` shows \`jobs\`)?
- Did "J.O.B.S: Show Status" run without error?
- Did the sidecar start? (If the extension logs a state, or the status
  message mentions the sidecar being ready vs. failing to spawn, report
  exactly what it says.)
- If anything failed: the exact error text and where it appeared (a VS Code
  notification, the Output panel for "J.O.B.S", or elsewhere).
`;
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const p = path.join(DIST_DIR, 'RUN-ON-MAC.md');
  fs.writeFileSync(p, content);
  log(`wrote ${p}`);
}

/** The bundled docs (extension/media/docs) are copied from the lab's own
 * sources, so a package never ships a stale checklist. */
function syncDocs() {
  run('node', [path.join('scripts', 'sync-docs.mjs')], { cwd: EXTENSION_DIR });
}

/** Looks inside the VSIX it just built (src/packaging/vsix.test.ts): both
 * sidecar binaries and the bundled docs must be in it. */
function verifyUniversalVsix(vsixPath) {
  run('node', ['--import', 'tsx', '--test', path.join('src', 'packaging', 'vsix.test.ts')], {
    cwd: EXTENSION_DIR,
    env: { ...process.env, JOBS_VSIX: vsixPath },
  });
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const { zigccDir } = parsed;
  const target = parsed.target ?? UNIVERSAL;
  if (target !== UNIVERSAL && !TARGETS[target]) {
    fail(`usage: node scripts/package.mjs [--target <${[UNIVERSAL, ...Object.keys(TARGETS)].join('|')}>]`);
  }
  const buildTargets = target === UNIVERSAL ? Object.keys(TARGETS) : [target];

  // B5: packaging is gated on the golden-ticket evals passing for every fixture.
  goldenGateOrExit();

  cleanBundleDir();
  for (const t of buildTargets) {
    const targetDir = buildBinary(t, { zigccDir });
    bundleBinary(t, targetDir);
  }
  syncDocs();
  buildExtensionBundle();
  stageSourceForVsix();
  let vsixPath;
  try {
    vsixPath = packageVsix(target);
  } finally {
    fs.rmSync(SOURCE_STAGE, { recursive: true, force: true });
  }
  const hash = writeChecksum(vsixPath);
  try {
    if (target === UNIVERSAL) verifyUniversalVsix(vsixPath);
  } catch (err) {
    fs.rmSync(`${vsixPath}.sha256`, { force: true }); // a package that failed its own look does not get to pass for a finished one
    throw err;
  }
  const lintPassed = runLint();
  if (target === 'darwin-arm64') writeRunOnMacDoc();

  const stat = fs.statSync(vsixPath);
  console.log('');
  console.log(`[package] target:     ${target} (${buildTargets.join(', ')})`);
  console.log(`[package] vsix:       ${vsixPath}`);
  console.log(`[package] size:       ${stat.size} bytes`);
  console.log(`[package] sha256:     ${hash}`);
  console.log(`[package] lint scan:  ${lintPassed ? 'PASS' : 'FAIL'}`);
  if (!lintPassed) {
    console.log(
      '[package] lint scan FAIL: the packaged .vsix contains a lab path or a probable secret. ' +
        'This used to be a known architectural issue (see the block comment at the top of this ' +
        'script); it is not expected any more, so treat a FAIL here as a real regression.',
    );
  }

  if (!lintPassed) {
    process.exitCode = 1;
  }
}

main();
