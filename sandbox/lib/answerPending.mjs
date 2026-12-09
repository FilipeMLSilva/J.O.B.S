// H16: a person answering a waiting decision while another command is queued behind it. The runner starts this next to the step
// (`alongside`, `answer-pending --after-ms N`); after N ms it runs the REAL `jobs run answer <id> 1` for the first waiting decision
// it finds in the storage folder (decision-pending.json), through the real headless CLI. Its stdin is closed when the step ends.
import * as fs from 'node:fs';
import * as path from 'node:path';

export async function runAnswerPending(argv, main) {
  const cfgAt = argv.indexOf('--config');
  const configFile = cfgAt >= 0 ? argv[cfgAt + 1] : undefined;
  const afterAt = argv.indexOf('--after-ms');
  const afterMs = afterAt >= 0 ? Number(argv[afterAt + 1]) : 3000;
  const storage = configFile ? JSON.parse(fs.readFileSync(configFile, 'utf8'))['jobs.headless.storagePath'] : undefined;
  await new Promise((r) => setTimeout(r, afterMs));
  const file = storage ? path.join(storage, 'decision-pending.json') : undefined;
  const raw = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  const items = Array.isArray(raw) ? raw : (raw?.pending ?? raw?.items ?? Object.values(raw ?? {}));
  const id = items[0]?.id;
  if (!id) {
    console.log('[answer-pending] no waiting decision found');
    return 1;
  }
  console.log(`[answer-pending] answering ${id} with option 1`);
  return await main(['--config', configFile, 'run', 'answer', id, '1']);
}
