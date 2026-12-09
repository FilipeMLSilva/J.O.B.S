#!/usr/bin/env node
// Writes headless/workflows/*.yml from extension/src/automations/workflowTemplates.ts.
// The committed files are generated; a test fails when they differ from this output.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { register as registerCjs } from 'tsx/cjs/api';

// Both hooks: the TypeScript sources are CommonJS, and their own imports go through `require` (see headless/bin/jobs.mjs).
register();
registerCjs();
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '..', 'workflows');
const { renderTemplates } = await import('../../extension/src/automations/workflowTemplates.ts');
fs.mkdirSync(out, { recursive: true });
for (const t of renderTemplates()) {
  fs.writeFileSync(path.join(out, t.file), t.yaml);
  console.log(`wrote workflows/${t.file}`);
}
