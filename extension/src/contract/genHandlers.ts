// Finds where each command's and each tool's handler lives, by scanning the source, and writes `handlers.generated.json` (catalogue.ts reads it).
// Run: `node --import tsx src/contract/genHandlers.ts` from extension/. contract/catalogue.test.ts recomputes the same scan and fails when the file is stale.
// Node only (fs); never imported by the extension bundle.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n) && !/[\\/]contract[\\/]/.test(p)) out.push(p);
  }
  return out;
}

/** A PO command or tool (`jobs.po.<id>`, `jobs_po<Id>`): derived from the PO registry, not scanned. `jobs_postReview` is NOT one (the capital letter decides). */
export const isPoDoor = (id: string): boolean => id.startsWith('jobs.po.') || /^jobs_po[A-Z]/.test(id);

export interface Handlers {
  commands: Record<string, string>;
  tools: Record<string, string>;
}

/** `ids` found as `registerCommand('<id>'` (commands) or `name: '<id>'` (tools) first, else as any string literal of that id. Posix paths relative to src; sorted. */
export function scanHandlers(commandIds: readonly string[], toolNames: readonly string[], skip: (id: string) => boolean = () => false): Handlers {
  const files = walk(SRC).map((p) => ({ rel: relative(SRC, p).replace(/\\/g, '/'), text: readFileSync(p, 'utf8') })).sort((a, b) => (a.rel < b.rel ? -1 : 1));
  const find = (id: string, strong: string): string | undefined => files.find((f) => f.text.includes(strong))?.rel ?? files.find((f) => f.text.includes(`'${id}'`))?.rel;
  const commands: Record<string, string> = {};
  const tools: Record<string, string> = {};
  for (const id of [...commandIds].sort()) {
    if (skip(id)) continue;
    const f = find(id, `registerCommand('${id}'`);
    if (f) commands[id] = f;
  }
  for (const id of [...toolNames].sort()) {
    if (skip(id)) continue;
    const f = find(id, `name: '${id}'`);
    if (f) tools[id] = f;
  }
  return { commands, tools };
}

if (require.main === module) {
  const manifest = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { contributes: { commands: { command: string }[]; languageModelTools: { name: string }[] } };
  const h = scanHandlers(
    manifest.contributes.commands.map((c) => c.command),
    manifest.contributes.languageModelTools.map((t) => t.name),
    isPoDoor,
  );
  writeFileSync(join(__dirname, 'handlers.generated.json'), JSON.stringify(h, null, 2) + '\n');
  console.log(`wrote ${Object.keys(h.commands).length} commands, ${Object.keys(h.tools).length} tools`);
}
