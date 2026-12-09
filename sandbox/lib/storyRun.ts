// A+I item 27: the real acceptance service (extension/src/acceptance/service.ts) over the real Jira REST client, headlessly.
//   jobs-entry.mjs story-run --keys ABC-1,ABC-2
// Prints one JSON line {stories:[{key, source, rows}]}. Read-only: the service has no write path; the scenario proves it from the journal.
import { createJiraClient } from '../../extension/src/jira/factory.js';
import { AcceptanceService } from '../../extension/src/acceptance/service.js';

export async function runStory(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const i = argv.indexOf('--keys');
  const keys = (i >= 0 ? argv[i + 1] ?? '' : '').split(',').filter(Boolean);
  if (keys.length === 0) throw new Error('story-run needs --keys A,B');
  const jira = createJiraClient({ env: { ...env, JOBS_JIRA_PAT: env.JOBS_JIRA_PAT ?? env.JOBS_ATLASSIAN_TOKEN }, url: () => env.JOBS_JIRA_URL });
  const service = new AcceptanceService({ jira, configuredField: () => undefined });
  const stories = [];
  for (const key of keys) {
    const s = await service.story(key);
    stories.push({ key, source: s.criteria.source, rows: s.criteria.rows.map((r) => r.text) });
  }
  console.log(JSON.stringify({ stories }));
  return 0;
}
