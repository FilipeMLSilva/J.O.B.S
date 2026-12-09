// Regenerates the PO actions' entries of package.json (`jobs.po.<id>` commands, their hidden palette entries and the `jobs_po<Id>` chat tools) from
// the registry (src/po/actions/actions.ts), so the declarations cannot drift from it. po/actions/registry.test.ts pins package.json equal to the registry.
// Usage (from extension/): node --import tsx scripts/sync-po-package.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, '..', 'package.json');
const { PO_ACTIONS } = await import('../src/po/actions/actions.ts');
const { commandIdOf, inputSchemaOf, toolNameOf, toolReferenceOf } = await import('../src/po/actions/registry.ts');

const raw = fs.readFileSync(file, 'utf8');
const pkg = JSON.parse(raw);
const c = pkg.contributes;

const commands = PO_ACTIONS.map((d) => ({ command: commandIdOf(d.id), title: `J.O.B.S: PO - ${d.title}` }));
const palette = PO_ACTIONS.map((d) => ({ command: commandIdOf(d.id), when: 'false' }));
const tools = PO_ACTIONS.map((d) => ({
  name: toolNameOf(d.id),
  toolReferenceName: toolReferenceOf(d.id),
  displayName: `J.O.B.S PO: ${d.title}`,
  modelDescription: `${d.description} PO mode only.`,
  canBeReferencedInPrompt: true,
  inputSchema: inputSchemaOf(d),
}));

const swap = (list, isPo, fresh) => {
  const at = list.findIndex(isPo);
  const rest = list.filter((x) => !isPo(x));
  const i = at < 0 ? rest.length : at;
  return [...rest.slice(0, i), ...fresh, ...rest.slice(i)];
};
c.commands = swap(c.commands, (x) => x.command.startsWith('jobs.po.'), commands);
c.menus.commandPalette = swap(c.menus.commandPalette, (x) => x.command.startsWith('jobs.po.'), palette);
c.languageModelTools = swap(c.languageModelTools, (x) => /^jobs_po[A-Z]/.test(x.name), tools);

const out = `${JSON.stringify(pkg, null, 2)}${raw.endsWith('\n') ? '\n' : ''}`;
fs.writeFileSync(file, out);
console.log(`[sync-po-package] ${PO_ACTIONS.length} PO actions: commands, palette and tools written (${out === raw ? 'no change' : 'changed'})`);
