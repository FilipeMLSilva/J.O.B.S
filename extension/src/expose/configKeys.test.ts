//

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const SRC = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, unknown> } } };
const declared = new Set(Object.keys(pkg.contributes.configuration.properties));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.ts$/.test(n) && !/\.test\.ts$/.test(n) ? [p] : [];
  });
}

/** Every `jobs.*` key a source file writes with `getConfiguration('jobs.section').update('key', ...)` (also through a `cfg()` helper in the same file). */
function writtenKeys(): { key: string; file: string }[] {
  const out: { key: string; file: string }[] = [];
  for (const file of sources(SRC)) {
    const text = readFileSync(file, 'utf8');
    const sections = [...text.matchAll(/getConfiguration\('(jobs(?:\.[\w.]+)?)'\)/g)].map((m) => m[1]!);
    if (sections.length === 0) continue;
    for (const m of text.matchAll(/(?:getConfiguration\('jobs[\w.]*'\)|cfg\(\))\s*\.update\('([\w.]+)'/g)) {
      const key = m[1]!;
      for (const s of new Set(sections)) out.push({ key: `${s}.${key}`, file });
    }
  }
  return out;
}

test('the scan sees the Expose path writing jobs.expose.enabled and jobs.expose.live (so the test below is not vacuous)', () => {
  const keys = writtenKeys().map((w) => w.key);
  assert.ok(keys.includes('jobs.expose.enabled'));
  assert.ok(keys.includes('jobs.expose.live'));
  // (the autonomous switches are written through a computed key, jobs.autonomous.skip.<gate>: the scan cannot see them, and package.json declares all five)
});

test('every jobs.* setting the extension writes (Expose included) is declared in package.json, so VS Code never refuses it as "not a registered configuration"', () => {
  // A file that reads several sections yields combinations; a key is fine when ANY section of that file declares it.
  const perFile = new Map<string, Set<string>>();
  for (const w of writtenKeys()) {
    const leaf = w.key.slice(w.key.lastIndexOf('.') + 1);
    (perFile.get(`${w.file}\u0000${leaf}`) ?? perFile.set(`${w.file}\u0000${leaf}`, new Set()).get(`${w.file}\u0000${leaf}`)!).add(w.key);
  }
  const missing = [...perFile].filter(([, keys]) => ![...keys].some((k) => declared.has(k))).map(([id, keys]) => `${[...keys].join(' | ')} (${id.split('\u0000')[0]!.replace(SRC, 'src')})`);
  assert.deepEqual(missing, []);
});
