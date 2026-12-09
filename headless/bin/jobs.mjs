#!/usr/bin/env node
// Entry point: `node headless/bin/jobs.mjs run <behaviour> [args]`.
// Runs the TypeScript sources through tsx (a dev dependency of this package). Both of tsx's hooks are registered: the sources are CommonJS
// (no "type": "module"), so their own imports are `require` calls, which only the CommonJS hook resolves (`./x.js` to `x.ts`). With the ESM
// hook alone the CLI did not start on Node 25 ("Cannot find module './behaviours.js'", 2026-10-23); older Node versions hid it.
import { readFileSync } from 'node:fs';
import { register } from 'tsx/esm/api';
import { register as registerCjs } from 'tsx/cjs/api';

// The sources read J.O.B.S's own version from a build-time define; run from source there is none, so say it here
// (extension/src/version.ts, route 2) from the one place it lives, extension/package.json.
globalThis.__JOBS_VERSION__ = JSON.parse(readFileSync(new URL('../../extension/package.json', import.meta.url), 'utf8')).version;

register();
registerCjs();
const { main } = await import('../src/cli.ts');
process.exitCode = await main(process.argv.slice(2));
