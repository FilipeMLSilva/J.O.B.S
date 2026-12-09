#!/usr/bin/env node
// The green-test stamp: proof that `npm test` passed on EXACTLY this tree, so `jobs verify` need not run it a second time.
//   node scripts/test-stamp.mjs hash            print the content hash of the tree
//   node scripts/test-stamp.mjs check           exit 0 and print "reused ..." when a valid stamp matches the tree, else exit 1 and say why
//   node scripts/test-stamp.mjs show            print the stamp
// The hash covers every file that can change a test result: the extension and headless sources, tests, fixtures, package.json /
// package-lock.json / tsconfig, the scripts, the recorded contracts, the Rust crates (the sidecar the tests spawn) and the root
// manifests. It does not cover build outputs (target, dist, out, bin, node_modules), the sandbox, mutation output or logs.
// The stamp is only ever written by test-run.mjs after BOTH suites passed; a missing, corrupt, failed or stale stamp is ignored.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STAMP_VERSION = 1;
export const jobsRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Top-level folders that are outputs or not read by `npm test`. */
const TOP_EXCLUDE = new Set(['target', 'dist', 'dist-legacy', 'mutants.out', 'mutants.out.old', 'mutation', 'sandbox', 'field reports', 'probe', 'node_modules', '.git']);
/** Folders under extension/ (and headless/) that are build or run outputs. */
const NESTED_EXCLUDE = new Set(['extension/bin', 'extension/dist', 'extension/out', 'extension/e2e-output', 'extension/test-output', 'extension/.cache', 'extension/source', 'headless/dist']);
/** Top-level files that matter to the tests (the bundled checklist copy, the workspace manifests). Other root docs (STATUS, HANDOVER, TODO) do not. */
const TOP_FILES = new Set(['HUMAN-CHECKLIST.md', 'Cargo.toml', 'Cargo.lock', 'README.md', '.gitignore']);

/** Every file that counts, as sorted POSIX-style relative paths. */
export function listCovered(root) {
  const out = [];
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || NESTED_EXCLUDE.has(r) || (!rel && TOP_EXCLUDE.has(e.name))) continue;
        walk(path.join(abs, e.name), r);
      } else if (e.isFile()) {
        if (!rel && !TOP_FILES.has(e.name)) continue;
        if (e.name.endsWith('.vsix') || e.name.endsWith('.log')) continue;
        out.push(r);
      }
    }
  };
  walk(root, '');
  return out.sort();
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** { file: sha256 } for every covered file. */
export function fileHashes(root) {
  const files = {};
  for (const rel of listCovered(root)) files[rel] = sha(fs.readFileSync(path.join(root, rel)));
  return files;
}

/** One hash over the names and contents of the covered files (plus the stamp format and the Node major, which can change results). */
export function hashOf(files) {
  const h = createHash('sha256');
  h.update(`stamp-v${STAMP_VERSION};node${process.versions.node.split('.')[0]}\n`);
  for (const rel of Object.keys(files).sort()) h.update(`${rel}\0${files[rel]}\n`);
  return h.digest('hex');
}
export const treeHash = (root = jobsRoot()) => hashOf(fileHashes(root));

/** Where the stamp lives: $JOBS_TEST_STAMP_FILE, else $JOBS_DATA_DIR/test-stamp/npm-test.json, else <root>/target/test-stamp/npm-test.json. */
export function stampPath(root = jobsRoot(), env = process.env) {
  if (env.JOBS_TEST_STAMP_FILE) return path.resolve(env.JOBS_TEST_STAMP_FILE);
  const data = (env.JOBS_DATA_DIR ?? '').trim();
  return data ? path.join(path.resolve(data), 'test-stamp', 'npm-test.json') : path.join(root, 'target', 'test-stamp', 'npm-test.json');
}

export function writeStamp(file, stamp) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: STAMP_VERSION, ok: true, ...stamp }, null, 1));
}

/** Read a stamp. Returns { stamp } or { reason } (never throws): missing, unreadable, corrupt, wrong version, or not a green run. */
export function readStamp(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { reason: 'no stamp' };
  }
  let s;
  try {
    s = JSON.parse(raw);
  } catch {
    return { reason: 'stamp is corrupt' };
  }
  if (!s || typeof s !== 'object' || s.version !== STAMP_VERSION) return { reason: 'stamp has another version' };
  if (s.ok !== true) return { reason: 'stamp is from a failed run' };
  if (typeof s.hash !== 'string' || !/^[0-9a-f]{64}$/.test(s.hash)) return { reason: 'stamp has no valid hash' };
  const fails = (s.extension?.fail ?? 0) + (s.headless?.fail ?? 0);
  if (!Number.isFinite(fails) || fails !== 0 || !(s.extension?.pass > 0)) return { reason: 'stamp records failures or no passes' };
  return { stamp: s };
}

/** Is there a green stamp for exactly this tree? { reuse: true, message } or { reuse: false, reason }. */
export function checkStamp(root = jobsRoot(), env = process.env) {
  const r = readStamp(stampPath(root, env));
  if (!r.stamp) return { reuse: false, reason: r.reason };
  const now = treeHash(root);
  if (now !== r.stamp.hash) return { reuse: false, reason: `the tree changed since the green run (stamp ${r.stamp.hash.slice(0, 8)}, tree ${now.slice(0, 8)})` };
  const s = r.stamp;
  return {
    reuse: true,
    message: `reused green npm test from ${s.at}, hash ${s.hash.slice(0, 8)} (extension ${s.extension.pass} pass / ${s.extension.fail} fail, headless ${s.headless.pass} pass / ${s.headless.fail} fail, ${s.seconds}s)`,
  };
}

/** Pull "ℹ pass 12" style totals out of node's test summary (the last occurrence wins). */
export function parseCounts(text) {
  const grab = (k) => {
    const m = [...text.matchAll(new RegExp(`^(?:ℹ|#) ${k} (\\d+)`, 'gm'))];
    return m.length ? Number(m[m.length - 1][1]) : undefined;
  };
  return { pass: grab('pass'), fail: grab('fail'), tests: grab('tests') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const cmd = process.argv[2];
  if (cmd === 'hash') console.log(treeHash());
  else if (cmd === 'check') {
    const r = checkStamp();
    console.log(r.reuse ? r.message : `no reuse: ${r.reason}`);
    process.exit(r.reuse ? 0 : 1);
  } else if (cmd === 'show') {
    const r = readStamp(stampPath());
    console.log(r.stamp ? JSON.stringify({ ...r.stamp, files: undefined }, null, 1) : r.reason);
  } else {
    console.error('usage: test-stamp.mjs hash | check | show');
    process.exit(2);
  }
}
