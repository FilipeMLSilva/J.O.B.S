// Every credit-cap refusal site throws a `CreditCapError`. The pipeline recognises a cap by that TYPE (`isCreditStop({code})`), never by the words of the
// message, and retries a plain error that only says "credit cap" once: so no untyped refusal may remain. A source scan, tested both ways: the real tree is clean, and a
// planted untyped throw is caught. The scan counts what it looked at (zero of zero is not a pass).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const SRC = join(__dirname, '..');

/** Words that say "this is a credit-cap refusal". */
const CAP_WORDS = /credit[ -]?cap|creditsPer(?:Run|Day|Month)|Nothing was sent\. Raise/i;

export interface Site {
  file: string;
  line: number;
  text: string;
}

/** Every `new <Error>(...)` (any error class but `CreditCapError`) whose arguments name the credit cap: an untyped refusal. */
export function untypedCapRefusals(file: string, text: string): Site[] {
  const out: Site[] = [];
  const re = /new\s+(\w*Error)\s*\(/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1] === 'CreditCapError') continue;
    // the arguments: up to the matching close of this call (a bounded forward scan, strings and templates included)
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
    }
    const args = text.slice(m.index, i);
    if (CAP_WORDS.test(args)) out.push({ file, line: text.slice(0, m.index).split('\n').length, text: args.slice(0, 120) });
  }
  return out;
}

/** The sites that DO throw the typed error. */
export const typedSites = (text: string): number => (text.match(/new\s+CreditCapError\s*\(/g) ?? []).length;

function sources(dir: string, out: { file: string; text: string }[] = []): { file: string; text: string }[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) out.push({ file: relative(SRC, p).split('\\').join('/'), text: readFileSync(p, 'utf8') });
  }
  return out;
}

test('M5: the scan catches a planted untyped credit-cap refusal, in each of the shapes it could take', { timeout: 10_000 }, () => {
  assert.equal(untypedCapRefusals('x.ts', "throw new Error('the per-run credit cap refused the call');").length, 1);
  assert.equal(untypedCapRefusals('x.ts', 'throw new Error(`credit cap reached: ${n}`);').length, 1);
  assert.equal(untypedCapRefusals('x.ts', "return Promise.reject(new RangeError('Nothing was sent. Raise jobs.budget.creditsPerDay'));").length, 1);
  assert.equal(untypedCapRefusals('x.ts', "throw new Error('Raise ' + jobs.budget.creditsPerRun);").length, 1);
  // and what is fine stays fine
  assert.equal(untypedCapRefusals('x.ts', 'throw new CreditCapError(breach);').length, 0);
  assert.equal(untypedCapRefusals('x.ts', "throw new Error('the file is missing');").length, 0);
  assert.equal(typedSites('throw new CreditCapError(breach);'), 1);
});

test('M5: every credit-cap refusal site in the product throws CreditCapError: no untyped one remains', { timeout: 60_000 }, () => {
  const files = sources(SRC);
  assert.ok(files.length > 500, `the scan looked at ${files.length} source files`);
  const typed = files.reduce((n, f) => n + typedSites(f.text), 0);
  assert.ok(typed >= 1, 'at least one typed refusal site exists (budget/credits.ts creditHook.guard)');
  assert.ok(files.some((f) => f.file === 'budget/credits.ts' && typedSites(f.text) >= 1), 'the refusal site is in budget/credits.ts');
  const bad = files.flatMap((f) => untypedCapRefusals(f.file, f.text));
  assert.deepEqual(bad, [], `untyped credit-cap refusals (throw a CreditCapError instead): ${bad.map((b) => `${b.file}:${b.line}`).join(', ')}`);
});
