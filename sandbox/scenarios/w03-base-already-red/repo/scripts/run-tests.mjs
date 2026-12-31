// The repo's test entry: `npm test`. Journals that it ran (sandbox only), then runs the node test runner.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
if (process.env.JOBS_SANDBOX_JOURNAL) appendFileSync(process.env.JOBS_SANDBOX_JOURNAL, JSON.stringify({ t: new Date().toISOString(), who: 'testcmd', cwd: process.cwd(), argv: ['npm', 'test'] }) + '\n');
const r = spawnSync(process.execPath, ['--test'], { stdio: 'inherit' });
process.exit(r.status ?? 1);
