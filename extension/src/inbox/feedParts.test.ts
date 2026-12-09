// The small parts of the live inbox: gh api output parsing, the guarded command shapes, cadence, the board shape,
// the chime mapping.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updateClickFromUi } from '../github/mergeConsent.js';
import { GuardedRunner, refusalFor } from '../live/allowList.js';
import { RecordingRunner } from '../live/fakePorts.js';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import { BACKLOG_HIDDEN_TYPES, boardScope, buildBoard, BOARD_FIELDS, hiddenTypesFrom, JiraBoard, markOffBacklog, openJql, pickBoard, recentJql, sprintJql } from './board.js';
import { backoffDelay, cadenceMs, nextDelay } from './cadence.js';
import { RateLimitError } from './feedTypes.js';
import { GhCliApi, parseInclude, retryAfterMs } from './ghApi.js';
import { mentions } from './prFeed.js';
import { chimeFor } from './sounds.js';

const NOW = Date.parse('2026-10-07T12:00:00Z');

test('parseInclude reads the status, the lowercase headers and the body', () => {
  const out = 'HTTP/2.0 200 OK\r\nETag: W/"abc"\r\nX-Poll-Interval: 60\r\nLast-Modified: Wed, 07 Oct 2026 08:00:00 GMT\r\n\r\n{"login":"alice-dev"}';
  const p = parseInclude(out)!;
  assert.equal(p.status, 200);
  assert.equal(p.headers['etag'], 'W/"abc"');
  assert.equal(p.headers['x-poll-interval'], '60');
  assert.equal(p.body, '{"login":"alice-dev"}');
  assert.equal(parseInclude('gh: not logged in')?.status, undefined);
  assert.equal(parseInclude('HTTP/1.1 304 Not Modified\nETag: "x"\n\n')?.status, 304);
});

test('retryAfterMs prefers Retry-After, falls back to the rate-limit reset', () => {
  assert.equal(retryAfterMs({ 'retry-after': '120' }, NOW), 120_000);
  assert.equal(retryAfterMs({ 'x-ratelimit-reset': String(NOW / 1000 + 90) }, NOW), 90_000);
  assert.equal(retryAfterMs({}, NOW), undefined);
});

test('GhCliApi sends --hostname and conditional headers, reads a 304 and an ETag, and raises RateLimitError', async () => {
  const replies: string[] = [
    'HTTP/2.0 200 OK\r\nETag: "e1"\r\n\r\n[1]',
    'HTTP/2.0 304 Not Modified\r\nETag: "e1"\r\n\r\n',
    'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 45\r\n\r\n{"message":"slow down"}',
    'HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ' + String(Math.floor(NOW / 1000) + 30) + '\r\n\r\n{"message":"API rate limit exceeded"}',
    'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}',
  ];
  const runner = new RecordingRunner(() => ({ code: 0, stdout: replies.shift()!, stderr: '' }));
  const api = new GhCliApi(new GuardedRunner(runner), 'ghe.example.test', undefined, () => NOW);
  const ok = await api.get('notifications?all=true&participating=true&per_page=50');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['etag'], '"e1"');
  const nm = await api.get('repos/acme/widget-api/pulls/7', { etag: '"e1"', lastModified: 'Wed, 07 Oct 2026 08:00:00 GMT' });
  assert.equal(nm.status, 304);
  assert.deepEqual(runner.calls[1]!.args, ['api', '--include', '--hostname', 'ghe.example.test', '-H', 'If-None-Match: "e1"', '-H', 'If-Modified-Since: Wed, 07 Oct 2026 08:00:00 GMT', 'repos/acme/widget-api/pulls/7']);
  await assert.rejects(api.get('user'), (e: unknown) => e instanceof RateLimitError && e.retryAfterMs === 45_000 && e.status === 429);
  await assert.rejects(api.get('user'), (e: unknown) => e instanceof RateLimitError && e.retryAfterMs === 30_000 && e.status === 403);
  await assert.rejects(api.get('user'), (e: unknown) => e instanceof Error && !(e instanceof RateLimitError) && /Not Found/.test(e.message));
});

test('the guarded runner lets the feed read and nothing else on `gh api`', () => {
  const ok = (args: string[]) => assert.equal(refusalFor('gh', args), undefined, args.join(' '));
  const no = (args: string[]) => assert.match(refusalFor('gh', args) ?? '', /allow-list|refused|never/, args.join(' '));
  ok(['api', '--include', '--hostname', 'ghe.example.test', 'notifications?all=true&participating=true&per_page=50']);
  ok(['api', '--include', '--hostname', 'github.com', '-H', 'If-None-Match: W/"abc"', 'repos/acme/widget-api/pulls/7']);
  ok(['api', 'user']);
  ok(['api', '--include', 'repos/acme/widget-api/compare/1111111...2222222']);
  ok(['api', '--include', 'repos/acme/widget-api/commits/' + 'a'.repeat(40) + '/check-runs?per_page=100']);
  ok(['api', '--include', 'repos/acme/widget-api/issues/7/comments?per_page=100']);
  no(['api', '-X', 'POST', 'repos/acme/widget-api/pulls/7/comments']);
  no(['api', '-X', 'DELETE', 'repos/acme/widget-api/pulls/7']);
  no(['api', '--method', 'PUT', 'repos/acme/widget-api/pulls/7/merge']);
  no(['api', 'repos/acme/widget-api/pulls/7/merge']);
  no(['api', '-f', 'body=x', 'repos/acme/widget-api/issues/7/comments']);
  no(['api', '--include', '-H', 'Authorization: token x', 'user']);
  no(['api', '--include', '--hostname', '-evil', 'user']);
  no(['api', 'repos/acme/widget-api/contents/secret.txt']);
  no(['api', '--include', 'user', 'repos/acme/widget-api/pulls/7']);
  no(['api', '--paginate', 'notifications']);
  // The one write that was already allowed is untouched.
  ok(['api', '-X', 'POST', 'repos/acme/widget-api/branches/feat-x/rename', '-f', 'new_name=feat-y']);
});

test('cadence: defaults, clamping, the poll-interval floor and the backoff floor', () => {
  const s = { focusedMinutes: 10, unfocusedMinutes: 30 };
  assert.equal(cadenceMs(true, s), 600_000);
  assert.equal(cadenceMs(false, s), 1_800_000);
  assert.equal(cadenceMs(true, { focusedMinutes: 0, unfocusedMinutes: 30 }), 60_000, 'never faster than a minute');
  assert.equal(cadenceMs(true, { focusedMinutes: Number.NaN, unfocusedMinutes: 30 }), 600_000);
  const base = { now: 1000, lastPollAt: 0, focused: true, settings: s, pollIntervalSec: undefined, backoffUntil: 0 };
  assert.equal(nextDelay(base), 599_000);
  assert.equal(nextDelay({ ...base, pollIntervalSec: 3600 }), 3_599_000);
  assert.equal(nextDelay({ ...base, backoffUntil: 5_000_000 }), 4_999_000);
  assert.equal(nextDelay({ ...base, lastPollAt: undefined }), 600_000);
  assert.equal(nextDelay({ ...base, lastPollAt: -10_000_000 }), 0);
});

test('backoff doubles to an hour and obeys Retry-After', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffDelay(n, undefined) / 60_000), [1, 2, 4, 8, 16, 32, 60, 60]);
  assert.equal(backoffDelay(1, 300_000), 300_000);
  assert.equal(backoffDelay(5, 5_000), 5_000, 'the server knows better than our doubling');
  assert.equal(backoffDelay(1, 99 * 3_600_000), 6 * 3_600_000, 'but only up to a ceiling');
});

test('mentions matches a whole @login only', () => {
  assert.equal(mentions('please look @alice-dev', 'alice-dev'), true);
  assert.equal(mentions('@Alice-Dev ping', 'alice-dev'), true);
  assert.equal(mentions('cc @alice-developer', 'alice-dev'), false);
  assert.equal(mentions('mail alice-dev@example.test', 'alice-dev'), false);
  assert.equal(mentions('nothing', ''), false);
});

const flat = (key: string, status: string, over: Record<string, unknown> = {}) => ({ key, summary: `${key} work`, status, assignee: 'Bob Dev', updated: '2026-10-06T10:00:00Z', created: '2026-09-01T10:00:00Z', priority: 'Medium', issuetype: 'Story', ...over });

test('the board merges the sprint and the 7-day window on the flat Data Center shape and drops old Done', () => {
  const sprint = [flat('ABC-1', 'In Progress'), flat('ABC-2', 'Done', { updated: '2026-09-20T10:00:00Z' }), flat('ABC-3', 'To Do', { assignee: null })];
  const recent = [flat('ABC-1', 'In Progress'), flat('ABC-4', 'Backlog', { created: '2026-10-05T10:00:00Z', updated: '2026-10-05T10:00:00Z' }), flat('ABC-5', 'Done', { updated: '2026-10-05T10:00:00Z' })];
  const board = buildBoard(sprint, recent, NOW);
  assert.deepEqual(board.map((t) => t.key).sort(), ['ABC-1', 'ABC-3', 'ABC-4', 'ABC-5']);
  const by = Object.fromEntries(board.map((t) => [t.key, t]));
  assert.equal(by['ABC-1']!.sprint, true);
  assert.equal(by['ABC-1']!.assignee, 'Bob Dev');
  assert.equal(by['ABC-1']!.recent, 'updated');
  assert.equal(by['ABC-3']!.assignee, null);
  assert.equal(by['ABC-4']!.sprint, false);
  assert.equal(by['ABC-4']!.recent, 'added');
  assert.equal(by['ABC-5']!.recent, 'updated', 'Done inside the window stays');
});

test('Every open ticket is on the board, whenever it last moved; with no sprint the 7-day window alone left them out', () => {
  const old = { updated: '2026-08-01T10:00:00Z', created: '2026-07-01T10:00:00Z' };
  const open = [flat('ABC-20', 'New', old), flat('ABC-21', 'Ready', old), flat('ABC-1', 'In Progress')];
  const board = buildBoard([], [flat('ABC-1', 'In Progress')], NOW, open);
  assert.deepEqual(board.map((t) => t.key).sort(), ['ABC-1', 'ABC-20', 'ABC-21']);
  const by = Object.fromEntries(board.map((t) => [t.key, t]));
  assert.deepEqual([by['ABC-20']!.sprint, by['ABC-20']!.recent], [false, undefined], 'an old open ticket is on the board, not marked recent');
  assert.equal(by['ABC-1']!.recent, 'updated');
  assert.equal(openJql('ABC'), 'project = ABC AND statusCategory != Done ORDER BY updated DESC');
});

test('the board also reads the nested Cloud shape and object-valued fields', () => {
  const nested = { key: 'ABC-9', fields: { summary: 'nested', status: { name: 'In Review' }, assignee: { displayName: 'Cy Dev' }, updated: '2026-10-06T10:00:00Z', created: '2026-10-06T10:00:00Z', priority: { name: 'High' }, issuetype: { name: 'Bug' } } };
  const [t] = buildBoard([nested], [], NOW);
  assert.equal(t!.status, 'In Review');
  assert.equal(t!.assignee, 'Cy Dev');
  assert.equal(t!.priority, 'High');
  assert.equal(t!.issuetype, 'Bug');
});

test('JiraBoard asks with the field list, the doc JQL, and learns who I am once', async () => {
  const jira = new FakeJira({
    me: { name: 'alice', displayName: 'Alice Dev' },
    search: (q) => (q.jql.includes('openSprints()') ? [flat('ABC-1', 'In Progress')] : [flat('ABC-4', 'Backlog', { created: '2026-10-05T10:00:00Z' })]),
  });
  const board = new JiraBoard(jira);
  assert.equal(board.ready(), true);
  const out = await board.load('ABC', NOW);
  assert.equal(out.me, 'Alice Dev');
  assert.equal(out.tickets.length, 2);
  const searches = jira.of('searchAll');
  // a third search, every open ticket of the project.
  assert.deepEqual(searches.map((c) => c.args.jql), [sprintJql('ABC'), recentJql('ABC'), openJql('ABC')]);
  for (const c of searches) assert.deepEqual(c.args.fields, BOARD_FIELDS);
  assert.deepEqual(BOARD_FIELDS, ['summary', 'status', 'assignee', 'updated', 'created', 'priority', 'issuetype', 'reporter', 'labels', 'components']);
  const again = await board.load('ABC', NOW, 'Alice Dev');
  assert.equal(jira.of('myself').length, 1, 'known me is not asked again');
  assert.equal(again.me, 'Alice Dev');
  await assert.rejects(board.load('abc', NOW), /project key/);
});

test('JiraBoard is not ready without an address (it never prompts for anything)', () => {
  assert.equal(new JiraBoard(new FakeJira({ url: '' })).ready(), false);
});

test('JiraBoard shows what it could read when the sprint search fails, with a warning', async () => {
  const jira = new FakeJira({
    search: (q) => {
      if (q.jql.includes('openSprints()')) throw new Error('no sprints');
      return [flat('ABC-4', 'Backlog', { created: '2026-10-05T10:00:00Z' })];
    },
  });
  const out = await new JiraBoard(jira).load('ABC', NOW, 'Me');
  assert.match(out.warning ?? '', /sprint could not be read/);
  assert.equal(out.tickets.length, 1);
});

test('JiraBoard.issue reads one ticket with the card fields', async () => {
  const jira = new FakeJira({ issues: { 'ABC-7': restIssue('ABC-7', { assignee: { displayName: 'Cy Dev' }, priority: { name: 'High' }, description: 'Why' }) } });
  const d = await new JiraBoard(jira).issue('ABC-7');
  assert.deepEqual([d.key, d.summary, d.status, d.assignee, d.priority, d.description], ['ABC-7', 'Summary of ABC-7', 'To Do', 'Cy Dev', 'High', 'Why']);
  assert.deepEqual(jira.of('issue')[0]!.args.fields, ['summary', 'status', 'assignee', 'description', 'priority', 'issuetype', 'updated']);
});

test('chimeFor: needs-you outranks good news; off or unfocused is silent; info events never sound', () => {
  const ev = (type: string, tone: 'needs_you' | 'good_news' | 'info') => ({ type: type as never, tone });
  const on = { enabled: true, focused: true };
  assert.equal(chimeFor([ev('approved', 'good_news'), ev('ci_failed', 'needs_you')], on), 'needs_you');
  assert.equal(chimeFor([ev('approved', 'good_news'), ev('merged', 'good_news')], on), 'good_news');
  assert.equal(chimeFor([ev('new_commits', 'info'), ev('closed', 'info')], on), undefined);
  assert.equal(chimeFor([ev('ci_failed', 'needs_you')], { enabled: false, focused: true }), undefined);
  assert.equal(chimeFor([ev('ci_failed', 'needs_you')], { enabled: true, focused: false }), undefined);
  assert.equal(chimeFor([], on), undefined);
});

// ---- M6: the board carries each ticket's place in Jira's priority list

import { annotatePriorities, readBoardIssue } from './board.js';

const SCHEME5 = [{ id: '1', name: 'Highest' }, { id: '2', name: 'High' }, { id: '3', name: 'Medium' }, { id: '4', name: 'Low' }, { id: '5', name: 'Lowest' }];

test('M6 the board asks Jira for the priority field, and reads its name and id', () => {
  assert.ok(BOARD_FIELDS.includes('priority'));
  const t = readBoardIssue(restIssue('ABC-1', { priority: { id: '2', name: 'High' } }) as unknown as Record<string, unknown>)!;
  assert.equal(t.priority, 'High');
  assert.equal(t.priorityId, '2');
  const none = readBoardIssue(restIssue('ABC-2', {}) as unknown as Record<string, unknown>)!;
  assert.equal(none.priority, undefined);
  assert.equal('priorityId' in none, false);
});

test('M6 annotatePriorities: by id first, then by name; a ticket with no priority, or one the list does not hold, gets no position', () => {
  const out = annotatePriorities(
    [{ priority: 'High', priorityId: '2' }, { priority: 'medium' }, { priority: 'Weird' }, {}, { priority: 'Renamed', priorityId: '5' }],
    SCHEME5,
  );
  assert.deepEqual(out.map((t) => [t.priorityPos, t.priorityCount]), [[1, 5], [2, 5], [undefined, undefined], [undefined, undefined], [4, 5]]);
  assert.deepEqual(annotatePriorities([{ priority: 'High' }], []), [{ priority: 'High' }], 'no list: untouched');
});

test('M6 JiraBoard.load reads the scheme once and annotates every ticket; when the scheme cannot be read the tickets still load (the name decides)', async () => {
  const issues = { 'ABC-1': restIssue('ABC-1', { priority: { id: '1', name: 'Highest' } }), 'ABC-2': restIssue('ABC-2', { priority: { id: '4', name: 'Low' } }) };
  const jira = new FakeJira({ issues, priorities: SCHEME5 });
  const ok = await new JiraBoard(jira).load('ABC', NOW);
  assert.deepEqual(ok.tickets.map((t) => [t.key, t.priorityPos, t.priorityCount]).sort(), [['ABC-1', 0, 5], ['ABC-2', 3, 5]]);
  assert.equal(jira.calls.filter((c) => c.op === 'priorities').length, 1);
  const broken = new FakeJira({ issues, priorities: SCHEME5, fail: { priorities: new Error('403') } });
  const fallback = await new JiraBoard(broken).load('ABC', NOW);
  assert.equal(fallback.tickets.length, 2);
  assert.ok(fallback.tickets.every((t) => t.priorityPos === undefined && t.priority !== undefined));
});

test('Only what the Jira board shows: its filter and its column statuses scope every search; Kanban asks no sprint; the setting picks the board; no board API: the project', async () => {
  const scrum = { id: 12, name: 'Team board', type: 'scrum' };
  const kanban = { id: 7, name: 'Support', type: 'kanban' };
  assert.deepEqual(pickBoard([kanban, scrum]), scrum);
  assert.deepEqual(pickBoard([kanban]), kanban);
  assert.equal(pickBoard([]), undefined);
  assert.equal(pickBoard([scrum], 99)!.id, 99, 'the setting wins, even for a board not listed under the project');
  const scope = boardScope('ABC', { filterId: '4100', statusIds: ['1', '3', '10001'] });
  assert.equal(scope, 'project = ABC AND filter = 4100 AND status in (1, 3, 10001)');
  assert.equal(boardScope('ABC', { filterId: '', statusIds: [] }), 'project = ABC');

  const jira = new FakeJira({ boards: [kanban, scrum], boardConfigs: { 12: { filterId: '4100', statusIds: ['1', '3', '10001'] }, 7: { filterId: '77', statusIds: ['1'] } }, search: () => [] });
  await new JiraBoard(jira).load('ABC', NOW, 'Me');
  assert.deepEqual(jira.of('searchAll').map((c) => c.args.jql), [sprintJql('ABC', scope), recentJql('ABC', scope), openJql('ABC', scope)]);
  assert.match(String(jira.of('searchAll')[2]!.args.jql), /^project = ABC AND filter = 4100 AND status in \(1, 3, 10001\) AND statusCategory != Done/);

  const kb = new FakeJira({ boards: [kanban, scrum], boardConfigs: { 7: { filterId: '77', statusIds: ['1'] } }, search: () => [] });
  const board = new JiraBoard(kb, { boardId: () => 7 });
  await board.load('ABC', NOW, 'Me');
  assert.deepEqual(kb.of('searchAll').map((c) => c.args.jql), [recentJql('ABC', boardScope('ABC', { filterId: '77', statusIds: ['1'] })), openJql('ABC', boardScope('ABC', { filterId: '77', statusIds: ['1'] }))], 'board 7 is Kanban: no sprint search');
  assert.equal(kb.of('boards').length, 1, 'the list says the named board is Kanban');
  await board.load('ABC', NOW + 60_000, 'Me');
  assert.equal(kb.of('boardConfig').length, 1, 'the configuration is read once an hour');

  const traces: string[] = [];
  const broken = new FakeJira({ fail: { boards: new Error('HTTP 404') }, search: () => [] });
  await new JiraBoard(broken, { trace: (l) => traces.push(l) }).load('ABC', NOW, 'Me');
  assert.deepEqual(broken.of('searchAll').map((c) => c.args.jql), [sprintJql('ABC'), recentJql('ABC'), openJql('ABC')]);
  assert.match(traces.join('\n'), /could not be read \(HTTP 404\); the whole project is read/);
});

test('Only the rows of the board\'s planning view are on the backlog: its open sprints and its backlog section; Epics and Sagas never', () => {
  const t = (key: string, sprint: boolean, issuetype = 'Story') => ({ key, sprint, issuetype });
  const marked = markOffBacklog([t('ABC-1', true), t('ABC-2', false), t('ABC-3', false), t('ABC-4', false, 'Epic'), t('ABC-5', true, 'saga')], new Set(['ABC-2', 'ABC-4']), BACKLOG_HIDDEN_TYPES);
  assert.deepEqual(marked.map((x) => [x.key, x.offBacklog === true]), [['ABC-1', false], ['ABC-2', false], ['ABC-3', true], ['ABC-4', true], ['ABC-5', true]]);
  const unknown = markOffBacklog([t('ABC-3', false), t('ABC-4', false, 'Epic')], undefined, BACKLOG_HIDDEN_TYPES);
  assert.deepEqual(unknown.map((x) => x.offBacklog === true), [false, true], 'the backlog unknown: only the issue type decides');
  assert.equal(markOffBacklog([t('ABC-4', false, 'Epic')], undefined, [])[0]!.offBacklog, undefined, 'an empty list hides no type');
});

test('The board reads its backlog section and marks what is not on it; Kanban and an unreadable backlog do not hide stories', async () => {
  const scrum = { id: 12, name: 'Team board', type: 'scrum' };
  const issues = [restIssue('ABC-1'), restIssue('ABC-2'), restIssue('ABC-3'), restIssue('ABC-4', { issuetype: { name: 'Epic' } })];
  const search = (q: { jql: string }) => (/openSprints/.test(q.jql) ? issues.slice(0, 1) : issues);
  const jira = new FakeJira({ boards: [scrum], boardConfigs: { 12: { filterId: '4100', statusIds: ['1'] } }, backlogs: { 12: ['ABC-2', 'ABC-4'] }, search });
  const out = await new JiraBoard(jira).load('ABC', NOW, 'Me');
  assert.deepEqual(out.tickets.map((x) => [x.key, x.offBacklog === true]).sort(), [['ABC-1', false], ['ABC-2', false], ['ABC-3', true], ['ABC-4', true]]);
  assert.deepEqual(jira.of('boardBacklog').map((c) => c.args.boardId), [12]);

  const traces: string[] = [];
  const noBacklog = new FakeJira({ boards: [scrum], boardConfigs: { 12: { filterId: '4100', statusIds: ['1'] } }, search });
  const out2 = await new JiraBoard(noBacklog, { trace: (l) => traces.push(l), hiddenTypes: () => ['Epic'] }).load('ABC', NOW, 'Me');
  assert.deepEqual(out2.tickets.filter((x) => x.offBacklog).map((x) => x.key), ['ABC-4']);
  assert.match(traces.join('\n'), /the backlog of board 12 could not be read/);

  const kanban = new FakeJira({ boards: [{ id: 7, name: 'Support', type: 'kanban' }], boardConfigs: { 7: { filterId: '77', statusIds: ['1'] } }, backlogs: { 7: [] }, search });
  await new JiraBoard(kanban).load('ABC', NOW, 'Me');
  assert.equal(kanban.of('boardBacklog').length, 0, 'a Kanban board has no planning view of sprints');

  const all = new FakeJira({ boards: [scrum], boardConfigs: { 12: { filterId: '4100', statusIds: ['1'] } }, backlogs: { 12: ['ABC-2', 'ABC-4'] }, search });
  const out3 = await new JiraBoard(all, { boardOnly: () => false }).load('ABC', NOW, 'Me');
  assert.equal(all.of('boardBacklog').length, 0, 'Board only off: the backlog section is not read');
  assert.deepEqual(out3.tickets.filter((x) => x.offBacklog).map((x) => x.key), ['ABC-4'], 'Board only off: only the hidden types are left out');
});

test('The Hide switches: each one that is on hides its issue types, at its default when unset; other types are added; nothing on hides nothing', () => {
  assert.deepEqual(BACKLOG_HIDDEN_TYPES, ['Epic', 'Saga', 'Initiative', 'Test', 'Test Set', 'Test Plan', 'Test Execution', 'Precondition']);
  const settings: Record<string, unknown> = { 'jira.hide.epics': false, 'jira.hide.subtasks': true, 'jira.hide.tests': false, 'jira.hide.otherTypes': [' Feature ', '', 3] };
  assert.deepEqual(hiddenTypesFrom((k) => settings[k]), ['Saga', 'Initiative', 'Sub-task', 'Subtask', 'Feature']);
  const off: Record<string, unknown> = { 'jira.hide.epics': false, 'jira.hide.sagas': false, 'jira.hide.initiatives': false, 'jira.hide.tests': false };
  assert.deepEqual(hiddenTypesFrom((k) => off[k]), []);
});

test('Gh pr ready is allowed in one shape only: <n> --repo [host/]o/r (no --undo, no other flag)', () => {
  assert.equal(refusalFor('gh', ['pr', 'ready', '12', '--repo', 'ghe.example.test/acme/api']), undefined);
  assert.equal(refusalFor('gh', ['pr', 'ready', '12', '--repo', 'acme/api']), undefined);
  for (const args of [['pr', 'ready', '12', '--repo', 'acme/api', '--undo'], ['pr', 'ready', '--undo', '12'], ['pr', 'ready', 'x', '--repo', 'acme/api'], ['pr', 'ready', '12']]) {
    assert.match(refusalFor('gh', args) ?? '', /gh pr ready/, args.join(' '));
  }
});

test('Updating a pull request with its base is allowed as a merge only: gh pr update-branch <n> --repo, or the PUT update-branch API of one pull request', () => {
  // Both shapes now also need the person's UpdateClick for that pull request (live/updateClick.test.ts holds the rest).
  const upd = updateClickFromUi({ repo: 'ghe.example.test/acme/api', number: 319, headSha: 'a'.repeat(40), headRef: 'feat/x', own: true }, 1);
  assert.equal(refusalFor('gh', ['pr', 'update-branch', '319', '--repo', 'ghe.example.test/acme/api'], upd), undefined);
  assert.equal(refusalFor('gh', ['api', '--method', 'PUT', '--hostname', 'ghe.example.test', 'repos/acme/api/pulls/319/update-branch'], upd), undefined);
  for (const args of [['pr', 'update-branch', '319', '--repo', 'acme/api', '--rebase'], ['pr', 'update-branch', '319']]) assert.match(refusalFor('gh', args, upd) ?? '', /update-branch/, args.join(' '));
  assert.ok(refusalFor('gh', ['api', '--method', 'PUT', '--hostname', 'ghe.example.test', 'repos/acme/api/pulls/319/merge']), 'never the merge API');
  assert.ok(refusalFor('gh', ['api', '--method', 'PUT', '--hostname', 'ghe.example.test', 'repos/acme/api/pulls/319/update-branch', '-f', 'x=y']), 'no extra field');
});

// ---- the Jira Team on board tickets (`team:` in jobs.tickets.ignore) ------------------------------------------------------

import { TEAM_PLUGIN } from '../jira/team.js';

test('On a site with a Team field the board asks for it too and each ticket carries its team ({id,name} on Data Center, {id,title} on Cloud), or null for none', async () => {
  const TEAM = 'customfield_10500';
  const jira = new FakeJira({
    fields: [{ id: TEAM, name: 'Team', custom: true, type: 'any', plugin: TEAM_PLUGIN }],
    search: () => [
      restIssue('ABC-1', { summary: 'a', status: { name: 'To Do' }, [TEAM]: { id: 31415, name: 'Fixture' } }),
      restIssue('ABC-2', { summary: 'b', status: { name: 'To Do' }, [TEAM]: { id: '40200', title: 'Falcon' } }),
      restIssue('ABC-3', { summary: 'c', status: { name: 'To Do' }, [TEAM]: null }),
    ],
  });
  const out = await new JiraBoard(jira).load('ABC', NOW, 'Me');
  for (const c of jira.of('searchAll')) assert.ok((c.args.fields as string[]).includes(TEAM), 'the Team field rides along');
  const byKey = Object.fromEntries(out.tickets.map((t) => [t.key, t.team]));
  assert.deepEqual(byKey, { 'ABC-1': { id: '31415', name: 'Fixture' }, 'ABC-2': { id: '40200', name: 'Falcon' }, 'ABC-3': null });
  const plain = await new JiraBoard(new FakeJira({ search: () => [restIssue('ABC-1', { summary: 'a', status: { name: 'To Do' } })] })).load('ABC', NOW, 'Me');
  assert.equal('team' in plain.tickets[0]!, false, 'no Team field on the site: the team is not known (not "none")');
});

test('The Ready statuses of a Kanban board are those of the columns PO mode reads as Ready (with its stage map)', async () => {
  const { readyStatusesOf } = await import('./board.js');
  const columns = [{ name: 'Backlog', statusIds: ['1'] }, { name: 'Prioritized', statusIds: ['2'] }, { name: 'In Progress', statusIds: ['3'] }, { name: 'Done', statusIds: ['4'] }];
  const statuses = [{ id: '1', name: 'New', category: 'new' }, { id: '2', name: 'Open', category: 'new' }, { id: '3', name: 'In Progress', category: 'indeterminate' }, { id: '4', name: 'Resolved', category: 'done' }];
  assert.deepEqual(readyStatusesOf(columns, statuses), ['open']);
  assert.deepEqual(readyStatusesOf(columns, statuses, { Prioritized: 'backlog' }), [], 'the person moved that column to Backlog');
});
