// Projects across instances (Alpha and Beta): the links Setup takes, the map, and the Jira and Confluence routing built on it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialChain, type TokenSource } from '../github/credentials.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { JiraClient, jqlForInstance, jqlProjects } from '../jira/client.js';
import { jiraSecretSource, JIRA_PAT_SECRET_KEY, jiraHostSecretKey } from '../jira/credentials.js';
import { ConfluenceClient } from '../confluence/client.js';
import { confluenceHostSecretKey, confluenceSecretSource, CONFLUENCE_SECRET_KEY } from '../confluence/credentials.js';
import { forTicket, parseConfluenceLink, parseGithubLink, parseJiraLink, projectFromLinks, ProjectMap, readProjects, upsertProject, type LegacySettings, type ProjectEntry } from './projects.js';

const ALPHA_JIRA = 'https://alpha.example.net/jira';
const BETA_JIRA = 'https://jira.beta.example.net';
const ALPHA_WIKI = 'https://alpha.example.net/confluence';
const BETA_WIKI = 'https://confluence.beta.example.net';

const cc: ProjectEntry = { name: 'Widget', jiraUrl: BETA_JIRA, jiraProjects: ['WIDG'], board: 90305, repos: ['beta-github.example.net/widgets/widget-app'], confluenceUrl: BETA_WIKI, confluenceSpaces: ['widgets'] };
const legacy: LegacySettings = { jiraUrl: ALPHA_JIRA, jiraProjectKey: 'ACME', poProjects: ['ACME'], repo: 'alpha-github.example.net/ORG/web-app', confluenceUrl: ALPHA_WIKI, boardId: 7 };
const twoInstances = (): ProjectMap => new ProjectMap(() => [cc], () => legacy);

// ---- links ------------------------------------------------------------------------------------------------------------------

test('a Jira board link gives the address without its app path, the board and the project of its selected ticket', () => {
  assert.deepEqual(parseJiraLink('https://jira.beta.example.net/secure/RapidBoard.jspa?rapidView=90305&view=planning&selectedIssue=WIDG-728809&epics=visible'), {
    baseUrl: BETA_JIRA,
    board: 90305,
    issueKey: 'WIDG-728809',
    projectKey: 'WIDG',
  });
  assert.deepEqual(parseJiraLink('https://alpha.example.net/jira/browse/ACME-12'), { baseUrl: ALPHA_JIRA, issueKey: 'ACME-12', projectKey: 'ACME' });
  assert.deepEqual(parseJiraLink('https://alpha.example.net/jira/projects/ACME/summary'), { baseUrl: ALPHA_JIRA, projectKey: 'ACME' });
  assert.equal(parseJiraLink('not a link'), undefined);
});

test('a GitHub link gives host/owner/name, whatever page of the repository it points at', () => {
  assert.equal(parseGithubLink('https://beta-github.example.net/widgets/widget-app'), 'beta-github.example.net/widgets/widget-app');
  assert.equal(parseGithubLink('https://beta-github.example.net/widgets/widget-app/tree/main/src'), 'beta-github.example.net/widgets/widget-app');
  assert.equal(parseGithubLink('https://beta-github.example.net/widgets'), undefined);
});

test('a Confluence page link gives the address with its context path, the space and the page', () => {
  assert.deepEqual(parseConfluenceLink('https://confluence.beta.example.net/pages/viewpage.action?spaceKey=widgets&title=36.+Widget+-+Threat+Modelling'), {
    baseUrl: BETA_WIKI,
    spaceKey: 'widgets',
    title: '36. Widget - Threat Modelling',
  });
  assert.deepEqual(parseConfluenceLink('https://alpha.example.net/confluence/display/ACME/Home'), { baseUrl: ALPHA_WIKI, spaceKey: 'ACME', title: 'Home' });
  assert.deepEqual(parseConfluenceLink('https://alpha.example.net/confluence/pages/viewpage.action?pageId=123'), { baseUrl: ALPHA_WIKI, pageId: '123' });
});

test('three links make one project entry; what they do not say is listed', () => {
  const p = projectFromLinks({
    jira: 'https://jira.beta.example.net/secure/RapidBoard.jspa?rapidView=90305&selectedIssue=WIDG-728809',
    github: 'https://beta-github.example.net/widgets/widget-app',
    confluence: 'https://confluence.beta.example.net/pages/viewpage.action?spaceKey=widgets&title=Home',
  });
  assert.deepEqual(p.entry, { ...cc, name: 'WIDG' });
  assert.deepEqual(p.missing, []);
  const bare = projectFromLinks({ jira: 'https://jira.beta.example.net/secure/RapidBoard.jspa?rapidView=1', github: 'https://x.example/only-owner' });
  assert.equal(bare.missing.length, 2);
});

test('the saved list is read leniently and a second save of a project merges into it', () => {
  assert.deepEqual(readProjects([{ name: 'X', jiraProjects: 'abc, def', repos: ['bad repo', 'o/r'] }, 'junk', {}]), [
    { name: 'X', jiraUrl: '', jiraProjects: ['ABC', 'DEF'], board: 0, repos: ['o/r'], confluenceUrl: '', confluenceSpaces: [] },
  ]);
  const merged = upsertProject([cc], { ...cc, repos: ['beta-github.example.net/widgets/other'], board: 0 });
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]!.repos, [...cc.repos, 'beta-github.example.net/widgets/other']);
  assert.equal(merged[0]!.board, 90305);
});

// ---- the map ----------------------------------------------------------------------------------------------------------------

test('the legacy settings are the primary project; a ticket key, a board and a host find their instance', () => {
  const m = twoInstances();
  assert.deepEqual(m.jiraInstances(), [ALPHA_JIRA, BETA_JIRA]);
  assert.deepEqual(m.all().map((p) => p.name), ['ACME', 'Widget']);
  assert.equal(m.jiraOfIssue('WIDG-1'), BETA_JIRA);
  assert.equal(m.jiraOfIssue('ACME-1'), ALPHA_JIRA);
  assert.equal(m.jiraOfIssue('ZZZ-1'), undefined);
  assert.equal(m.jiraOfBoard(90305), BETA_JIRA);
  assert.equal(m.jiraOfBoard(7), ALPHA_JIRA);
  assert.equal(m.jiraOfHost('jira.beta.example.net'), BETA_JIRA);
  assert.equal(m.jiraOfHost('evil.example'), undefined);
  assert.deepEqual(m.reposOfIssue('WIDG-3'), cc.repos);
  assert.equal(m.confluenceOfSpace('WIDGETS'), BETA_WIKI);
  assert.deepEqual(m.jiraProjectKeys(), ['ACME', 'WIDG']);
});

test('an entry without an address belongs to the primary instance, and a project a search found is remembered', () => {
  const m = new ProjectMap(() => [{ ...cc, jiraUrl: '', jiraProjects: ['SIDE'], confluenceUrl: '' }], () => legacy);
  assert.equal(m.jiraOfProject('SIDE'), ALPHA_JIRA);
  assert.equal(m.jiraOfProject('NEW'), undefined);
  m.learnProject('NEW', BETA_JIRA);
  assert.equal(m.jiraOfProject('NEW'), BETA_JIRA);
});

// ---- JQL --------------------------------------------------------------------------------------------------------------------

test('the projects a JQL names, and the JQL each instance gets of a mixed list', () => {
  assert.deepEqual(jqlProjects('project in (ACME, "WIDG") AND assignee = currentUser()'), ['ACME', 'WIDG']);
  assert.deepEqual(jqlProjects('key in (WIDG-1, ACME-2) ORDER BY updated'), ['WIDG', 'ACME']);
  assert.deepEqual(jqlProjects('project != ACME AND project not in (WIDG)'), []);
  assert.deepEqual(jqlProjects('assignee = currentUser()'), []);
  assert.equal(jqlForInstance('project in (ACME, WIDG) AND status = Open', (p) => p === 'WIDG'), 'project in (WIDG) AND status = Open');
  assert.equal(jqlForInstance('project in (ACME) AND status = Open', (p) => p === 'WIDG'), undefined);
});

// ---- Jira routing -----------------------------------------------------------------------------------------------------------

const json = (status: number, body: unknown): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

class Fake implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly handler: (req: HttpRequest) => HttpResponse) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    return this.handler(req);
  }
}

const tokens = new Map<string, string>([
  [JIRA_PAT_SECRET_KEY, 'alpha-pat'],
  [jiraHostSecretKey('jira.beta.example.net'), 'cc-pat'],
]);

function jiraOn(handler: (req: HttpRequest) => HttpResponse, map: ProjectMap = twoInstances()) {
  const t = new Fake(handler);
  const source: TokenSource = jiraSecretSource({ get: async (k) => tokens.get(k) }, () => 'alpha.example.net');
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials: new CredentialChain([source]), baseUrl: () => ALPHA_JIRA, route: () => map });
  return { jira, t };
}

const issue = (key: string) => ({ id: '1', key, fields: { summary: key } });

test('a ticket goes to its own instance with that instance token; the shared token never leaves the primary', async () => {
  const { jira, t } = jiraOn((req) => json(200, issue(/issue\/([A-Z]+-\d+)/.exec(req.url)![1]!)));
  await jira.issue('WIDG-7');
  await jira.issue('ACME-7');
  assert.equal(t.sent[0]!.url, `${BETA_JIRA}/rest/api/2/issue/WIDG-7`);
  assert.equal(t.sent[0]!.headers!.authorization, 'Bearer cc-pat');
  assert.equal(t.sent[1]!.url, `${ALPHA_JIRA}/rest/api/2/issue/ACME-7`);
  assert.equal(t.sent[1]!.headers!.authorization, 'Bearer alpha-pat');
  assert.equal(jira.baseUrl('WIDG-7'), BETA_JIRA);
  assert.equal(jira.baseUrl(), ALPHA_JIRA);
});

test('an instance with no token of its own gets none (it is not sent the primary one)', async () => {
  const source = jiraSecretSource({ get: async (k) => (k === JIRA_PAT_SECRET_KEY ? 'alpha-pat' : undefined) }, () => 'alpha.example.net');
  assert.equal(await source.get('jira.beta.example.net'), undefined);
  assert.equal(await source.get('alpha.example.net'), 'alpha-pat');
});

test('creating a ticket, a board read and a link go where their project, board and ticket live', async () => {
  const { jira, t } = jiraOn((req) => (req.method === 'POST' && req.url.endsWith('/issue') ? json(201, { key: 'WIDG-9', id: '9' }) : json(200, { values: [], filter: {}, columnConfig: { columns: [] } })));
  await jira.create({ projectKey: 'WIDG', summary: 's', description: 'd' }, { runId: 'run-1' });
  await jira.boardConfig(90305);
  await jira.linkIssues('WIDG-1', 'WIDG-2', { runId: 'run-1' });
  assert.deepEqual(t.sent.map((r) => new URL(r.url).host), ['jira.beta.example.net', 'jira.beta.example.net', 'jira.beta.example.net']);
});

test('inside the work on a ticket, a call that names nothing (fields, a search) goes to that ticket instance', async () => {
  const { jira, t } = jiraOn((req) => json(200, req.url.includes('/field') ? [{ id: 'customfield_1', name: 'X' }] : { issues: [], total: 0 }));
  await forTicket('WIDG-1', async () => {
    await jira.fields();
    await jira.search({ jql: 'assignee = currentUser()' });
  });
  await jira.fields();
  assert.deepEqual(t.sent.map((r) => new URL(r.url).host), ['jira.beta.example.net', 'jira.beta.example.net', 'alpha.example.net']);
});

test('a search naming no project asks every instance and pages through them as one list', async () => {
  const { jira, t } = jiraOn((req) => {
    const u = new URL(req.url);
    const start = Number(u.searchParams.get('startAt'));
    const max = Number(u.searchParams.get('maxResults'));
    const pool = u.host === 'alpha.example.net' ? ['ACME-1', 'ACME-2', 'ACME-3'] : ['WIDG-1', 'WIDG-2'];
    return json(200, { startAt: start, maxResults: max, total: pool.length, issues: pool.slice(start, start + max).map(issue) });
  });
  const first = await jira.search({ jql: 'assignee = currentUser()', maxResults: 4 });
  assert.deepEqual(first.issues.map((i) => i.key), ['ACME-1', 'ACME-2', 'ACME-3', 'WIDG-1']);
  assert.equal(first.total, 5);
  const second = await jira.search({ jql: 'assignee = currentUser()', startAt: 4, maxResults: 4 });
  assert.deepEqual(second.issues.map((i) => i.key), ['WIDG-2']);
  const all = await jira.searchAll({ jql: 'assignee = currentUser()' });
  assert.equal(all.length, 5);
  assert.ok(t.sent.length >= 6);
});

test('a mixed project list is split: each instance is asked for its own projects only', async () => {
  const { jira, t } = jiraOn(() => json(200, { issues: [], total: 0 }));
  await jira.search({ jql: 'project in (ACME, WIDG) AND resolution = Unresolved' });
  const jqls = t.sent.map((r) => `${new URL(r.url).host} ${new URL(r.url).searchParams.get('jql')}`);
  assert.deepEqual(jqls, ['alpha.example.net project in (ACME) AND resolution = Unresolved', 'jira.beta.example.net project in (WIDG) AND resolution = Unresolved']);
});

test('an instance that fails is left out of a fan-out search; when all fail the failure is thrown', async () => {
  const { jira } = jiraOn((req) => (new URL(req.url).host === 'jira.beta.example.net' ? json(500, { errorMessages: ['down'] }) : json(200, { total: 1, issues: [issue('ACME-1')] })));
  assert.deepEqual((await jira.search({ jql: 'assignee = currentUser()' })).issues.map((i) => i.key), ['ACME-1']);
  const down = jiraOn(() => json(500, { errorMessages: ['down'] })).jira;
  await assert.rejects(down.search({ jql: 'assignee = currentUser()' }));
});

test('with one instance nothing changes: no fan-out, the address of old', async () => {
  const single = new ProjectMap(() => [], () => legacy);
  const { jira, t } = jiraOn(() => json(200, { issues: [], total: 0 }), single);
  await jira.search({ jql: 'assignee = currentUser()' });
  await jira.issue('WIDG-1').catch(() => undefined);
  assert.deepEqual(t.sent.map((r) => new URL(r.url).host), ['alpha.example.net', 'alpha.example.net']);
});

// ---- Confluence routing -----------------------------------------------------------------------------------------------------

test('Confluence: a page address on a known host, a space and a fan-out search each go to the right instance with its own token', async () => {
  const wikiTokens = new Map<string, string>([
    [CONFLUENCE_SECRET_KEY, 'alpha-wiki'],
    [confluenceHostSecretKey('confluence.beta.example.net'), 'cc-wiki'],
  ]);
  const t = new Fake((req) =>
    req.url.includes('/content/search')
      ? json(200, { results: [{ id: new URL(req.url).host === 'alpha.example.net' ? '1' : '2', title: 't', space: { key: 'S' } }] })
      : json(200, { id: '5', title: 'p', space: { key: 'widgets' }, version: { number: 1 }, body: { storage: { value: '<p>x</p>' } } }),
  );
  const wiki = new ConfluenceClient({
    http: new HttpClient({ transport: t, sleep: async () => undefined }),
    credentials: new CredentialChain([confluenceSecretSource({ get: async (k) => wikiTokens.get(k) }, () => 'alpha.example.net')]),
    baseUrl: () => ALPHA_WIKI,
    route: () => twoInstances(),
  });
  await wiki.view('https://confluence.beta.example.net/pages/viewpage.action?pageId=5');
  assert.equal(t.sent[0]!.url.startsWith(`${BETA_WIKI}/rest/api/content/5`), true);
  assert.equal(t.sent[0]!.headers!.authorization, 'Bearer cc-wiki');
  await wiki.search({ query: 'threat model', space: 'widgets' });
  assert.equal(new URL(t.sent[1]!.url).host, 'confluence.beta.example.net');
  const hits = await wiki.search({ query: 'threat model' });
  assert.deepEqual(hits.map((h) => h.id), ['1', '2']);
  // A page address on a host J.O.B.S does not know goes to the primary instance by id, never to that host.
  await wiki.view('https://evil.example/pages/viewpage.action?pageId=5');
  assert.equal(new URL(t.sent.at(-1)!.url).host, 'alpha.example.net');
});
