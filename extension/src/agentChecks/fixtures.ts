// Loading the fixture sets. A fixture is a JSON file `test-fixtures/agent-checks/<slot>/<id>.json` (`CheckFixture`, types.ts). The set of a slot has a VERSION:
// a hash of every fixture's file name and text, so editing, adding or removing a fixture is a new version and every stored result under the old one is a miss.
// The files are read through a port (the host reads the extension's folder; tests pass a map). `vscode`-free.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isCheckableSlot, type CheckableSlot, type CheckFixture, type FixtureSet, type CallExpect } from './types.js';

export interface FixtureSource {
  /** The fixture files of a slot: name and text, in any order. An empty list when the slot has none. */
  list(slot: CheckableSlot): Promise<{ name: string; text: string }[]>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One fixture file's text to a fixture, or why not. */
export function parseFixture(slot: CheckableSlot, name: string, text: string): { ok: true; fixture: CheckFixture } | { ok: false; error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, error: `${name}: not valid JSON` };
  }
  if (!isObj(v)) return { ok: false, error: `${name}: not an object` };
  if (typeof v.id !== 'string' || !v.id.trim()) return { ok: false, error: `${name}: no id` };
  if (v.slot !== slot) return { ok: false, error: `${name}: slot is ${String(v.slot)}, expected ${slot}` };
  if (v.kind !== 'call') return { ok: false, error: `${name}: kind ${String(v.kind)} is not run in 2.5.1 (only call)` };
  if (typeof v.source !== 'string' || typeof v.plants !== 'string') return { ok: false, error: `${name}: needs source and plants` };
  if (!isObj(v.input)) return { ok: false, error: `${name}: no input` };
  if (!isObj(v.expect)) return { ok: false, error: `${name}: no expect` };
  return { ok: true, fixture: { id: v.id, slot, kind: 'call', source: v.source, plants: v.plants, input: v.input, expect: v.expect as CallExpect } };
}

/** The version of a set of files: stable under the order they were listed in. */
export function setVersion(files: readonly { name: string; text: string }[]): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) h.update(`${f.name}\n${f.text.replace(/\r\n/g, '\n')}\n`);
  return h.digest('hex').slice(0, 12);
}

/** Never throws. A file that does not parse is an `errors` entry; the rest is still the set. */
export async function loadFixtureSet(src: FixtureSource, slot: string): Promise<FixtureSet | undefined> {
  if (!isCheckableSlot(slot)) return undefined;
  let files: { name: string; text: string }[];
  try {
    files = await src.list(slot);
  } catch (err) {
    return { slot, version: 'unreadable', fixtures: [], errors: [`could not read the fixtures: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const fixtures: CheckFixture[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const f of [...files].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = parseFixture(slot, f.name, f.text);
    if (!p.ok) errors.push(p.error);
    else if (seen.has(p.fixture.id)) errors.push(`${f.name}: duplicate id ${p.fixture.id}`);
    else {
      seen.add(p.fixture.id);
      fixtures.push(p.fixture);
    }
  }
  return { slot, version: setVersion(files), fixtures, errors };
}

/** The fixture files of `<extension>/test-fixtures/agent-checks/<slot>/`. */
export function folderFixtureSource(extensionPath: string): FixtureSource {
  return {
    async list(slot) {
      const dir = join(extensionPath, 'test-fixtures', 'agent-checks', slot);
      let names: string[];
      try {
        names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
      } catch {
        return [];
      }
      return Promise.all(names.map(async (name) => ({ name, text: await readFile(join(dir, name), 'utf8') })));
    },
  };
}

