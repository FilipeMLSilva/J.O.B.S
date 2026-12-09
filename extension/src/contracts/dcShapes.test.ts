// J10 contract, REST edition: the Data Center answers (the sandbox's loopback Jira REST stand-in, which serves the NESTED REST v2
// shape) are replayed through the real client code, so a client that sends `fields` the wrong way, or reads only the flat shape,
// fails against them. (The old MCP seed `mcp-atlassian.seed.jsonl` stays as the recorded Confluence/connector contract.)

import '../testEnv.js'; // J19: no tracker token from the shell
import { exposedSkip, labOnlyPath } from '../testLabOnly.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { JiraTicketSearch } from '../inbox/sources.js';
import { createJiraClient } from '../jira/factory.js';
import { FixedRepoResolver } from '../live/fakePorts.js';
import { JiraTicketSource } from '../live/ticketSource.js';

interface Stand {
  url: string;
  close(): Promise<void>;
}
let stand: Stand | undefined;
let dir = '';
// the loopback Jira stand-in lives in the lab's `sandbox`, which the shipped source copy does not include: skipped there, with why.
const STAND_IN = labOnlyPath('sandboxJiraRest');
const NO_SANDBOX = exposedSkip('sandboxJiraRest');

before(async () => {
  if (NO_SANDBOX) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-dc-shapes-'));
  fs.mkdirSync(path.join(dir, 'state'));
  fs.writeFileSync(path.join(dir, 'state', 'ticket.json'), JSON.stringify({ key: 'EXAMPLE-1', summary: 'Add a health check', description: 'Touch src/health.ts.', status: 'In Progress', labels: ['backend'] }));
  const mod = (await import(pathToFileURL(STAND_IN).href)) as { startJiraRest(env: NodeJS.ProcessEnv): Promise<Stand> };
  stand = await mod.startJiraRest({ ...process.env, JOBS_SANDBOX_STATE: path.join(dir, 'state'), JOBS_SANDBOX_TICKET: path.join(dir, 'state', 'ticket.json'), JOBS_SANDBOX_MODEL: path.join(dir, 'model.jsonl'), JOBS_JIRA_PAT: 'dc-pat' });
});
after(async () => {
  await stand?.close();
});

const client = () => createJiraClient({ env: { JOBS_JIRA_PAT: 'dc-pat' }, url: () => stand!.url });

test('contract (Data Center): the real ticket source reads the nested REST issue', { skip: NO_SANDBOX }, async () => {
  const ticket = await new JiraTicketSource(client(), new FixedRepoResolver()).getTicket('EXAMPLE-1');
  assert.equal(ticket.title, 'Add a health check');
  assert.equal(ticket.description, 'Touch src/health.ts.');
  assert.deepEqual(ticket.labels, ['backend']);
});

test('contract (Data Center): the real inbox search sends the JQL with a field list and reads nested rows', { skip: NO_SANDBOX }, async () => {
  const rows = await new JiraTicketSearch(client()).assigned();
  assert.deepEqual(rows.map((r) => [r.key, r.summary, r.status]), [['EXAMPLE-1', 'Add a health check', 'In Progress']]);
});

test('WRONG CLIENT: a bearer token the server does not know is a 401 the client reports, not an empty list', { skip: NO_SANDBOX }, async () => {
  const wrong = createJiraClient({ env: { JOBS_JIRA_PAT: 'not-the-token' }, url: () => stand!.url });
  await assert.rejects(new JiraTicketSearch(wrong).assigned(), /refused the Jira token/);
});
