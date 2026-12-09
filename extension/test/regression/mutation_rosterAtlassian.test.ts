// Mutation-killing tests for extension/src/roster/atlassian.ts (see mutation/REPORT.md).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adoptAtlassian, adoptedSummary, isJobsConnector, userMcpServerNames } from '../../src/roster/atlassian';

const atl = (env: Record<string, string>, extra: Record<string, unknown> = {}) => ({ command: 'uvx', args: ['mcp-atlassian'], env, ...extra });

test('only plain objects are read as server groups and entries', () => {
  for (const bad of [undefined, null, 5, 'x', true, []]) assert.deepEqual(userMcpServerNames([bad]), [], JSON.stringify(bad));
  assert.deepEqual(userMcpServerNames([{ servers: ['a'], mcpServers: 'b' }]), []);
  assert.deepEqual(userMcpServerNames([{ servers: { a: null, b: 5, c: 'x', d: {} } }]), ['d'], 'null, numbers and strings are not servers');
  assert.deepEqual(userMcpServerNames([{ servers: { b: {}, a: {} } }, { mcpServers: { c: {}, a: {} } }]), ['a', 'b', 'c'], 'merged, unique, sorted');
  assert.equal(adoptAtlassian([{ servers: { x: atl({ JIRA_URL: 'https://j.example.test' }) } }, { servers: [] }])?.server, 'x');
});

test('names that start with jobs: a separator or the end only', () => {
  assert.deepEqual(userMcpServerNames([{ servers: { jobs: {}, 'jobs-a': {}, jobs_a: {}, 'jobs.a': {}, jobsa: {}, ajobs: {}, 'a-jobs': {}, JOBS: {} } }]), ['a-jobs', 'ajobs', 'jobsa']);
});

test('env: only string values count, and a non-object env is empty', () => {
  const a = adoptAtlassian([{ servers: { x: { command: 'uvx', args: ['mcp-atlassian'], env: { JIRA_URL: 'https://j.example.test', CONFLUENCE_URL: 7, JIRA_PROJECTS_FILTER: null } } } }])!;
  assert.deepEqual(a, { server: 'x', jiraUrl: 'https://j.example.test', deployment: 'datacenter' });
  for (const env of [[], 'text', null, 5]) assert.equal(adoptAtlassian([{ servers: { x: { command: 'uvx', args: ['jira'], env } } }]), undefined, JSON.stringify(env));
});

test('a server is Atlassian by its name, command, arguments, address or the names of its variables', () => {
  const env = { JIRA_URL: 'https://j.example.test' };
  for (const e of [
    ['atlassian', { command: 'x', env }],
    ['x', { command: 'uvx mcp-atlassian', env }],
    ['x', { command: 'c', args: ['--jira'], env }],
    ['x', { command: 'c', url: 'https://confluence.example.test/mcp', env }],
    ['x', { command: 'c', env: { ...env } }],
  ] as const) assert.equal(adoptAtlassian([{ servers: { [e[0]]: e[1] } }])?.server, e[0], JSON.stringify(e));
  assert.equal(adoptAtlassian([{ servers: { notes: { command: 'node', env: { JIRA_URL: '' } } } }]), undefined, 'an empty address is no address');
  assert.equal(adoptAtlassian([{ servers: { notes: { command: 'node', env: { NOTES_DIR: '/x' } } } }]), undefined);
});

test('project: the first of a comma list, trimmed; a blank list gives none', () => {
  const p = (filter: string) => adoptAtlassian([{ servers: { x: atl({ JIRA_URL: 'https://j.example.test', JIRA_PROJECTS_FILTER: filter }) } }])!.projectKey;
  assert.equal(p(' ABC , DEF'), 'ABC');
  assert.equal(p('ABC'), 'ABC');
  assert.equal(p(''), undefined);
  assert.equal(p('   '), undefined);
});

test('addresses are trimmed; Confluence alone is adopted; a Cloud address is told from Data Center by the host suffix', () => {
  const a = adoptAtlassian([{ servers: { x: atl({ CONFLUENCE_URL: '  https://acme.atlassian.net/wiki  ' }) } }])!;
  assert.equal(a.confluenceUrl, 'https://acme.atlassian.net/wiki');
  assert.equal(a.jiraUrl, undefined);
  assert.equal(a.deployment, 'cloud');
  assert.equal(adoptAtlassian([{ servers: { x: atl({ JIRA_URL: 'https://evil-atlassian.net.example.test' }) } }])!.deployment, 'datacenter');
  assert.equal(adoptAtlassian([{ servers: { x: atl({ JIRA_URL: 'not a url' }) } }])!.deployment, undefined);
  const same = adoptAtlassian([{ servers: { x: atl({ JIRA_URL: 'https://j.example.test', JIRA_PERSONAL_TOKEN: 'a', CONFLUENCE_PERSONAL_TOKEN: 'a' }) } }])!;
  assert.equal(same.separateConfluenceToken, undefined);
  assert.equal(adoptAtlassian([{ servers: { x: atl({ JIRA_URL: 'https://j.example.test', CONFLUENCE_PERSONAL_TOKEN: 'b' }) } }])!.separateConfluenceToken, true);
});

test('the connector J.O.B.S writes is recognised only in its exact shape', () => {
  const mine = { command: 'uvx', args: ['mcp-atlassian'], env: { JIRA_PERSONAL_TOKEN: '${input:atlassian-token}' } };
  assert.equal(isJobsConnector('atlassian', mine), true);
  assert.equal(isJobsConnector('atlassian', { ...mine, args: undefined }), false);
  assert.equal(isJobsConnector('atlassian', { ...mine, args: 'mcp-atlassian' }), false);
  assert.equal(isJobsConnector('atlassian', { ...mine, env: undefined }), false);
  assert.equal(isJobsConnector('Atlassian', mine), false);
});

test('the summary lists only what there is, in order', () => {
  assert.equal(adoptedSummary({ server: 's', jiraUrl: 'J', confluenceUrl: 'C', deployment: 'cloud', projectKey: 'P' }), 'your existing "s" server (Jira J, Confluence C, Cloud, project P); its token is not copied, J.O.B.S uses its own pinned connector');
  assert.equal(adoptedSummary({ server: 's', deployment: 'datacenter' }), 'your existing "s" server (Data Center); its token is not copied, J.O.B.S uses its own pinned connector');
  assert.equal(adoptedSummary({ server: 's', jiraUrl: 'J' }), 'your existing "s" server (Jira J); its token is not copied, J.O.B.S uses its own pinned connector');
});
