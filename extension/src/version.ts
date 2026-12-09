// The one place J.O.B.S's own release version is read: extension/package.json. It has to work in three module
// systems, so it never uses `require` or `import.meta`:
//   1. built bundles (extension host, headless pack): esbuild injects `__JOBS_VERSION__` from package.json
//      (`define`, see extension/scripts/build.mjs and headless/scripts/pack.mjs). Works in CJS and ESM output.
//   2. an ESM host that loads these .ts files through tsx (headless/test-support/dry-jobs.mjs) sets
//      `globalThis.__JOBS_VERSION__` itself before importing.
//   3. CJS tsx tests: `__dirname` is defined, so package.json is read from disk beside `src/`.
// Used for the MCP `clientInfo.version`; contracts ignore that field, so a bump touches nothing else.
import * as fs from 'node:fs';
import * as path from 'node:path';

declare const __JOBS_VERSION__: string | undefined;

function readVersion(): string {
  if (typeof __JOBS_VERSION__ === 'string') return __JOBS_VERSION__;
  const injected = (globalThis as { __JOBS_VERSION__?: unknown }).__JOBS_VERSION__;
  if (typeof injected === 'string') return injected;
  if (typeof __dirname === 'string') {
    return (JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;
  }
  throw new Error('J.O.B.S version unavailable: no build-time define, no global, no __dirname');
}

export const EXTENSION_VERSION: string = readVersion();

/** The `clientInfo` J.O.B.S announces in the MCP `initialize` request. */
export const MCP_CLIENT_INFO = { name: 'jobs', version: EXTENSION_VERSION } as const;
