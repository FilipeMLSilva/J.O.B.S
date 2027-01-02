#!/usr/bin/env node
// `npm test` in extension/: the extension suite, then the headless suite (same commands and order as before), and on success a
// stamp (scripts/test-stamp.mjs) saying "this exact tree is green", which `jobs verify` reuses instead of running it all again.
// The tree hash is taken BEFORE the tests start, so an edit made during the run makes the stamp stale, never wrong.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileHashes, hashOf, jobsRoot, parseCounts, stampPath, writeStamp } from './test-stamp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = jobsRoot();

function run(command, args, cwd, shell = false) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, shell, windowsHide: true, stdio: ['inherit', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (d) => {
      tail = (tail + d.toString('utf8')).slice(-6000);
    };
    child.stdout.on('data', (d) => {
      process.stdout.write(d);
      keep(d);
    });
    child.stderr.on('data', (d) => {
      process.stderr.write(d);
      keep(d);
    });
    child.on('error', (e) => {
      console.error(e.message);
      resolve({ code: 1, tail });
    });
    child.on('close', (code) => resolve({ code: code ?? 1, tail }));
  });
}

const started = Date.now();
const files = fileHashes(root);
const hash = hashOf(files);

const ext = await run(
  process.execPath,
  [path.join(here, 'with-data-tmp.mjs'), 'node', '--import', 'tsx', '--import', './src/testEnv.ts', '--import', '../scripts/test-tmp-sweep.mjs', '--test', 'src/**/*.test.ts', 'test/**/*.test.ts'],
  path.join(root, 'extension'),
);
// Both parts always run: a failure in the first must not hide one in the second and cost another full round.
const head = await run('npm --prefix ../headless test', [], path.join(root, 'extension'), true);
if (ext.code !== 0 || head.code !== 0) process.exit(ext.code || head.code);

const extC = parseCounts(ext.tail);
const headC = parseCounts(head.tail);
if (extC.pass === undefined || extC.fail === undefined || headC.pass === undefined || headC.fail === undefined) {
  console.error('test-run: could not read the pass/fail totals from the test output; no stamp written');
} else {
  writeStamp(stampPath(root), {
    hash,
    files,
    at: new Date().toISOString(),
    seconds: Math.round((Date.now() - started) / 1000),
    extension: extC,
    headless: headC,
  });
  console.log(`test-run: stamp written (hash ${hash.slice(0, 8)}, extension ${extC.pass}/${extC.fail}, headless ${headC.pass}/${headC.fail})`);
}
