// The repo's test entry: it needs a tool that is not installed here.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
if (process.env.JOBS_SANDBOX_JOURNAL) appendFileSync(process.env.JOBS_SANDBOX_JOURNAL, JSON.stringify({ t: new Date().toISOString(), who: 'testcmd', cwd: process.cwd(), argv: ['npm', 'test'] }) + '\n');
const r = spawnSync('widget-device-farm', ['run'], { stdio: 'inherit' });
if (r.error) console.error('sh: widget-device-farm: command not found');
process.exit(r.status ?? 127);
