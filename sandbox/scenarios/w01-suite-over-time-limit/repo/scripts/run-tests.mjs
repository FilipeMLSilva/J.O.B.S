// The repo's test entry: a suite that needs far longer than the limit of this scenario.
import { appendFileSync } from 'node:fs';
if (process.env.JOBS_SANDBOX_JOURNAL) appendFileSync(process.env.JOBS_SANDBOX_JOURNAL, JSON.stringify({ t: new Date().toISOString(), who: 'testcmd', cwd: process.cwd(), argv: ['npm', 'test'] }) + '\n');
setTimeout(() => process.exit(0), 600_000);
