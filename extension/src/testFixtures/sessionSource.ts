import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The text of a pipeline run's source: session.ts and its layers (sessionParts.ts, sessionBase.ts, ...), for the tests that check how it is wired. */
export function sessionSource(): string {
  const dir = join(__dirname, '..', 'devagent', 'pipeline');
  const files = readdirSync(dir).filter((f) => /^session(?:Parts|Base|Setup|Planning|Writing|Tests|Review|Checks|Delivery)?\.ts$/.test(f));
  return files.map((f) => readFileSync(join(dir, f), 'utf8').replace(/\r\n/g, '\n')).join('\n');
}
