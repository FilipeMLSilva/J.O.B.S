// Entry of the pipeline bundle (headless/scripts/pack.mjs bundles this into one
// jobs.cjs). The same CLI as bin/jobs.mjs (cli.ts).
import { main } from './cli.js';

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
