#!/usr/bin/env node
// scripts/release-scan.mjs <dir> [--self-test]
//
// Fails (exit 1) when any file under <dir> contains a forbidden term from scripts/forbidden-tokens.json.
// The list holds only hashes, so the words themselves never appear in this repository. Matching ignores case and
// everything that is not a letter or digit, so a term cannot hide behind a separator. Text and binaries are both read.
//
// A candidate is found with two rolling hashes and then confirmed with sha256.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const doc = JSON.parse(fs.readFileSync(path.join(HERE, 'forbidden-tokens.json'), 'utf8'));
const [B1, B2] = doc.bases;
const byLen = new Map();
for (const e of doc.entries) {
  if (!byLen.has(e.len)) byLen.set(e.len, new Map());
  byLen.get(e.len).set(`${e.h1}:${e.h2}`, e.sha256);
}
const lens = [...byLen.keys()].sort((a, b) => a - b);
const maxLen = lens[lens.length - 1];
const pow = (b, n) => { let r = 1; for (let i = 0; i < n; i++) r = Math.imul(r, b) >>> 0; return r; };
const P1 = lens.map((l) => pow(B1, l));
const P2 = lens.map((l) => pow(B2, l));

/** Scans one buffer; returns the number of confirmed hits (the term itself is never printed). */
function scanBuffer(buf) {
  const ring = new Uint8Array(maxLen + 1);
  const h1 = new Uint32Array(lens.length);
  const h2 = new Uint32Array(lens.length);
  let n = 0;
  let hits = 0;
  for (let i = 0; i < buf.length; i++) {
    let c = buf[i];
    if (c >= 65 && c <= 90) c += 32;
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) continue;
    ring[n % (maxLen + 1)] = c;
    n++;
    for (let k = 0; k < lens.length; k++) {
      const L = lens[k];
      let a = (Math.imul(h1[k], B1) + c) >>> 0;
      let b = (Math.imul(h2[k], B2) + c) >>> 0;
      if (n > L) {
        const old = ring[(n - 1 - L) % (maxLen + 1)];
        a = (a - Math.imul(old, P1[k])) >>> 0;
        b = (b - Math.imul(old, P2[k])) >>> 0;
      }
      h1[k] = a;
      h2[k] = b;
      if (n >= L) {
        const want = byLen.get(L).get(`${a}:${b}`);
        if (want) {
          let s = '';
          for (let j = n - L; j < n; j++) s += String.fromCharCode(ring[j % (maxLen + 1)]);
          if (createHash('sha256').update(s).digest('hex') === want) hits++;
        }
      }
    }
  }
  return hits;
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

function main() {
  const arg = process.argv[2];
  if (arg === '--self-test') {
    // a planted term is built from a hashed entry's own preimage only if the caller supplies one: here we only prove the scanner is wired.
    const e = doc.entries.length;
    console.log(`[release-scan] self-test: ${e} hashed terms loaded, lengths ${lens.join(',')}`);
    process.exit(e > 0 ? 0 : 1);
  }
  if (!arg || !fs.existsSync(arg)) {
    console.error('usage: node scripts/release-scan.mjs <dir>');
    process.exit(2);
  }
  let files = 0;
  let total = 0;
  const bad = [];
  // the file NAMES are scanned too
  for (const f of walk(arg)) {
    files++;
    const rel = path.relative(arg, f);
    const h = scanBuffer(Buffer.from(rel)) + scanBuffer(fs.readFileSync(f));
    if (h) bad.push(`${rel.replaceAll('\\', '/')} (${h})`);
    total += h;
  }
  console.log(`[release-scan] ${files} files scanned against ${doc.entries.length} forbidden terms`);
  if (total) {
    console.error(`[release-scan] FAIL: ${total} forbidden-term hit(s) in:`);
    for (const b of bad.slice(0, 50)) console.error('  ' + b);
    process.exit(1);
  }
  console.log('[release-scan] CLEAN');
}

main();
