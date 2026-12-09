// Copies the lab's HUMAN-CHECKLIST.md into media/docs/ so the VSIX carries it.
// The lab copy (JOBS/HUMAN-CHECKLIST.md) is the source of truth; run by
// `jobs package` before every build, and by hand with `npm run sync-docs`.
// src/firstRun/docs.test.ts fails if the two drift.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(EXTENSION_DIR, '..', 'HUMAN-CHECKLIST.md');
const dest = path.join(EXTENSION_DIR, 'media', 'docs', 'HUMAN-CHECKLIST.md');

fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.copyFileSync(src, dest);
console.log(`synced ${path.relative(EXTENSION_DIR, dest)} from the lab checklist`);
