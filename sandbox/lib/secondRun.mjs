// K01: a second run on a ticket that another process is already working on. The runner starts this next to the first run
// (`alongside: ["second-run", "ABC-101"]`). It waits until the first run holds the ticket lock (its holder file appears under
// `<storage>/locks/`), then runs the REAL `jobs run run-ticket <KEY>` through the real headless CLI, and prints its exit code.
import * as fs from 'node:fs';
import * as path from 'node:path';

export async function runSecond(argv, main) {
  const cfgAt = argv.indexOf('--config');
  const configFile = cfgAt >= 0 ? argv[cfgAt + 1] : undefined;
  const key = argv[argv.indexOf('second-run') + 1];
  const storage = configFile ? JSON.parse(fs.readFileSync(configFile, 'utf8'))['jobs.headless.storagePath'] : undefined;
  const holder = storage ? path.join(storage, 'locks', `${key.toUpperCase()}.holder.json`) : undefined;
  const until = Date.now() + 60000;
  while (holder && !fs.existsSync(holder) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  if (!holder || !fs.existsSync(holder)) {
    console.log('[second-run] the first run never took the ticket lock');
    return 1;
  }
  console.log(`[second-run] the first run holds ${key}; starting a second run`);
  const code = await main(['--config', configFile, 'run', 'run-ticket', key]);
  console.log(`[second-run] exit code ${code}`);
  return code;
}
