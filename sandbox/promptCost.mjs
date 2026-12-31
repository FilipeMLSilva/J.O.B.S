#!/usr/bin/env node
// What a run sends to the model, per call: `node sandbox/promptCost.mjs [<scenario id>...]` (default: s01b-push-pr).
// Runs the scenarios with the stand-in model, keeps every prompt it was sent, and prints a table: the call, its size,
// how much of it an earlier call of the same run already sent, and its biggest parts. Tokens are an estimate (4 characters each).
// No real model is called. Exit code 1 when a scenario failed (its numbers are then of a run that stopped early).
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const SANDBOX = path.dirname(fileURLToPath(import.meta.url));
const tokens = (chars) => Math.round(chars / 4);

/** Characters of `text` in lines (of 25 or more characters) that `seen` already holds. */
export function repeated(text, seen) {
  let n = 0;
  for (const l of text.split('\n')) if (l.trim().length >= 25 && seen.has(l.trim())) n += l.length + 1;
  return n;
}

/** The parts of a prompt, cut at its headings (`## x`, `TITLE:` or `Title:` alone on a line), biggest first. */
export function parts(text) {
  const out = [{ name: '(start)', chars: 0 }];
  for (const l of text.split('\n')) {
    const h = /^#{1,4} (.+)$/.exec(l) ?? /^([A-Z][A-Za-z ,'()/-]{2,60}):\s*$/.exec(l) ?? /^-{3,} ?([^-].{2,60}?) ?-{3,}$/.exec(l);
    if (h) out.push({ name: h[1].trim(), chars: 0 });
    out[out.length - 1].chars += l.length + 1;
  }
  return out.filter((p) => p.chars > 0).sort((a, b) => b.chars - a.chars);
}

/** One row per prompt, in the order they were sent. */
export function rowsOf(prompts) {
  const seen = new Set();
  return prompts.map((p) => {
    const row = { call: p.split('\n').find((l) => l.trim())?.trim().slice(0, 70) ?? '(empty)', chars: p.length, again: repeated(p, seen), parts: parts(p).slice(0, 4) };
    for (const l of p.split('\n')) if (l.trim().length >= 25) seen.add(l.trim());
    return row;
  });
}

function main() {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['s01b-push-pr'];
  let failed = false;
  for (const id of ids) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-prompts-'));
    try {
      const r = spawnSync(process.execPath, [path.join(SANDBOX, 'run.mjs'), id], { encoding: 'utf8', env: { ...process.env, JOBS_SANDBOX_DUMP_PROMPTS: dir } });
      if (r.status !== 0) failed = true;
      const files = fs.readdirSync(dir).sort();
      const rows = rowsOf(files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')));
      const all = rows.reduce((n, x) => n + x.chars, 0);
      const again = rows.reduce((n, x) => n + x.again, 0);
      console.log(`\n## ${id}${r.status === 0 ? '' : ' (FAILED)'}: ${rows.length} calls, about ${tokens(all)} tokens sent, ${all ? Math.round((again / all) * 100) : 0}% already sent earlier in the run\n`);
      console.log('| call | tokens | sent before | biggest parts |\n|---|---|---|---|');
      for (const x of rows) console.log(`| ${x.call.replace(/\|/g, '/')} | ${tokens(x.chars)} | ${Math.round((x.again / Math.max(1, x.chars)) * 100)}% | ${x.parts.map((p) => `${p.name.slice(0, 40).replace(/\|/g, '/')} ${tokens(p.chars)}`).join(', ')} |`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
