// esbuild bundles for the extension. `vscode` is provided by the VS Code runtime, never bundled — that is also
// part of the no-network, no-stray-dependency guard this build is meant to satisfy (A3).
//
// Two outputs: `dist/jobs.js` is the extension itself (src/extension.ts); `dist/extension.js` is the loader stub
// (src/loader.ts) that package.json's `main` names. The stub runs `dist/jobs.js`, or, in live mode, the bundle the
// exposed source built (Expose goes live; see src/expose/loaderCore.ts).
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const common = {
  bundle: true,
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  define: { __JOBS_VERSION__: JSON.stringify(version) }, // the one version source: package.json (src/version.ts)
};

await build({ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/jobs.js' });
await build({ ...common, entryPoints: ['src/loader.ts'], outfile: 'dist/extension.js' });

// The flows with VS Code closed: a plain Node program (headless/src/background.ts), started by the switch "Run in the background"
await build({ ...common, entryPoints: ['../headless/src/background.ts'], outfile: 'dist/background.js' });

console.log('built dist/jobs.js (the extension) and dist/extension.js (the loader stub)');
