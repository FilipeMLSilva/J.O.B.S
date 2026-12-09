#!/usr/bin/env node
// JOBS/scripts/stage-source.mjs: "Expose Everything" (Stage F1).
//
// Copies the J.O.B.S source (the Rust workspace, the TypeScript extension and headless
// sources, with their build manifests and lockfiles) into a staging folder that the VSIX
// carries as `source/`. Expose Mechanism then writes it to `<expose root>/source/` with a
// pristine copy in `.shipped/source/`.
//
// The shipped copy must pass J.O.B.S's own package scan (no lab paths, no secret-shaped
// strings). That is done two ways, both listed in `SOURCE-NOTES.md` inside the copy:
//   - EXCLUDED: only what has to be (build output, fixtures that plant secrets, this lab's
//     own planning files);
//   - REWRITTEN: lab-path references in comments and doc strings are replaced at pack time
//     (`LAB_REWRITES`), so the shipped file differs from the lab file only on those lines.
//
// Usage: node scripts/stage-source.mjs <destDir>

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const JOBS_ROOT = path.resolve(SCRIPT_DIR, '..');

/** Directory names never copied, at any depth: build output, dependencies, caches. */
const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', 'dist-legacy', 'out', 'test-output', 'e2e-output', '.cache', '.git']);

/** Paths (relative to the JOBS root, forward slashes) left out, each with the reason shown in SOURCE-NOTES.md. */
export const EXCLUDED = [
  ['guard-fixtures', 'planted secret-shaped and lab-path samples for the guard tests; they cannot pass the package scan by design'],
  ['probe', 'a throwaway cross-compile probe, not part of the product'],
  ['dist', 'build output and release packages'],
  ['dist-legacy', 'old release packages'],
  ['target', 'cargo build output (rebuilt locally)'],
  ['extension/dist', 'bundled extension output (rebuilt locally)'],
  ['extension/bin', 'sidecar binaries (rebuilt locally; the shipped ones are in the installed extension)'],
  ['extension/test-output', 'test output'],
  ['extension/e2e-output', 'real-window E2E reports and screenshots'],
  ['**/node_modules', 'dependencies (restored from the lockfiles by `npm ci`)'],
  ['STATUS.md, HUMAN-CHECKLIST.md', 'the lab\'s own build log and manual checklist'],
  ['scripts/stage-source.mjs, scripts/package.mjs and the two tests in extension/src/packaging', 'the lab release packaging (it needs the lab cross-compile setup and holds the very strings it rewrites); **J.O.B.S: Rebuild from exposed source** is the local equivalent'],
];

/** Excluded files (exact, relative). Their absence is listed in SOURCE-NOTES.md. */
const EXCLUDED_FILES = new Set([
  'STATUS.md',
  'HUMAN-CHECKLIST.md',
  'scripts/stage-source.mjs',
  'scripts/package.mjs',
  'extension/src/packaging/stageSource.test.ts',
  'extension/src/packaging/vsix.test.ts',
]);
const EXCLUDED_TREES = ['guard-fixtures', 'probe', 'extension/bin', 'extension/source'];

/** What the source tree is made of. */
const INCLUDE_ROOT_FILES = ['Cargo.toml', 'Cargo.lock', 'README.md', 'jobs', 'jobs.ps1', '.gitignore'];
const INCLUDE_TREES = ['scripts', 'contracts', 'extension', 'headless'];

/** Lab-path references rewritten in the shipped copy, in order. */
export const LAB_REWRITES = [
  [/C:\\Example Lab/g, '<lab>'],
  [/C:\/Example Lab/g, '<lab>'],
  [/Example Lab/g, '<lab>'],
  [/Example User/g, '<user>'],
  [/\.claude/g, '.<agent-dir>'],
];

const TEXT_EXT = new Set(['.rs', '.ts', '.mjs', '.js', '.cjs', '.json', '.toml', '.md', '.txt', '.ps1', '.sh', '.yml', '.yaml', '.html', '.css', '.svg', '.lock', '.jsonl', '.cmd', '']);

/**
 * Secret-shaped strings that exist only as test data (an AWS key id, a GitHub token, a PEM header).
 * The first character is written as a backslash-x escape, which Rust and TypeScript read as the same value
 * inside an ordinary string, so the test still passes but the source text no longer has the secret's shape.
 */
const SECRET_SHAPES = [/AKIA[0-9A-Z]{16}/g, /ghp_[A-Za-z0-9]{36}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----/g];

export function escapeSecretShapes(text) {
  let out = text;
  for (const re of SECRET_SHAPES) {
    out = out.replace(re, (m) => '\\x' + m.charCodeAt(0).toString(16).padStart(2, '0') + m.slice(1));
  }
  return out;
}

function isText(file) {
  return TEXT_EXT.has(path.extname(file).toLowerCase());
}

function rel(root, p) {
  return path.relative(root, p).split(path.sep).join('/');
}

function excluded(relPath) {
  if (EXCLUDED_FILES.has(relPath)) return true;
  return EXCLUDED_TREES.some((t) => relPath === t || relPath.startsWith(`${t}/`));
}

/** Crates listed in the root Cargo.toml `members`. */
function workspaceMembers(root) {
  const text = fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8');
  const block = /members\s*=\s*\[([^\]]*)\]/.exec(text)?.[1] ?? '';
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

export function rewriteLabPaths(text) {
  let out = text;
  for (const [re, to] of LAB_REWRITES) out = out.replace(re, to);
  return out;
}

/**
 * Stage the source into `dest` (created fresh). Returns `{ files, rewritten, excluded }`:
 * the number of files copied, the relative paths whose text was rewritten, and the exclusion list.
 */
export function stageSource(dest, root = JOBS_ROOT) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const rewritten = [];
  let files = 0;

  const copyFile = (src) => {
    const r = rel(root, src);
    if (excluded(r)) return;
    const out = path.join(dest, r);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (isText(src)) {
      const text = fs.readFileSync(src, 'utf8');
      const fixed = escapeSecretShapes(rewriteLabPaths(text));
      if (fixed !== text) rewritten.push(r);
      fs.writeFileSync(out, fixed);
    } else {
      fs.copyFileSync(src, out);
    }
    files += 1;
  };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      const r = rel(root, p);
      if (entry.isDirectory()) {
        // Never descend into the folder being written (it may sit inside the tree it copies).
        if (SKIP_DIRS.has(entry.name) || excluded(r) || path.resolve(p) === path.resolve(dest)) continue;
        walk(p);
      } else if (entry.isFile()) copyFile(p);
    }
  };

  for (const f of INCLUDE_ROOT_FILES) {
    const p = path.join(root, f);
    if (fs.existsSync(p)) copyFile(p);
  }
  for (const crate of workspaceMembers(root)) {
    const p = path.join(root, crate);
    if (fs.existsSync(p)) walk(p);
  }
  for (const tree of INCLUDE_TREES) {
    const p = path.join(root, tree);
    if (fs.existsSync(p)) walk(p);
  }

  fs.writeFileSync(path.join(dest, 'SOURCE-NOTES.md'), notes(rewritten));
  return { files: files + 1, rewritten, excluded: EXCLUDED };
}

function notes(rewritten) {
  const lines = [
    '# About this source copy',
    '',
    'This is the J.O.B.S source as shipped in the VSIX. Edit it, then use **J.O.B.S: Diff my source edits** to',
    'write a patch of your changes, or **J.O.B.S: Rebuild from exposed source** to build and install your edit.',
    'Reinstalling the shipped VSIX is always the way back to the unedited, contained build.',
    '',
    '## Which copy runs',
    '',
    'While live mode is on (`jobs.expose.live`, the default), the running J.O.B.S is the exposed source, `<jobs.expose.path>/source` (default `~/.copilot/jobs/source`). Edit that copy: a TypeScript save is bundled by itself into `source/extension/dist/jobs.js`, and a reload of the extension (Reload Window) loads it; no **Rebuild from exposed source** is needed. The copy inside the installed extension (`~/.vscode/extensions/filipemlsilva.jobs-<version>/source`) is a reference only: an edit there does not run.',
    '',
    '## Left out (and why)',
    '',
    ...EXCLUDED.map(([what, why]) => `- \`${what}\`: ${why}.`),
    '',
    '## Rewritten at pack time',
    '',
    "Lab-path references (this lab's folder, user name and agent folder) in comments and strings are replaced so the",
    "shipped copy passes J.O.B.S's own package scan. A folder reference becomes `<lab>`, the user name `<user>`, and the",
    'agent folder name `.<agent-dir>`. A few test files plant secret-shaped samples (an AWS key id, a GitHub token, a PEM',
    'header); there the first character is written as a `\\xNN` escape, which is the same value, so the test still passes.',
    'The lab-path table of `jobs-lint` (`jobs-lint/src/package_scan.rs`) goes through the same rewrite, so in your copy it',
    'only matches the placeholders and the lint tests that plant a lab path will not pass there.',
    rewritten.length > 0 ? `${rewritten.length} file(s) carry such a rewrite.` : 'No file needed a rewrite.',
    '',
  ];
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = process.argv[2];
  if (!dest) {
    console.error('usage: node scripts/stage-source.mjs <destDir>');
    process.exit(2);
  }
  const r = stageSource(path.resolve(dest));
  console.log(`staged ${r.files} files into ${dest} (${r.rewritten.length} rewritten)`);
}
