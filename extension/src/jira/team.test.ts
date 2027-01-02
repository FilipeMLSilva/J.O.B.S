// The Plans team of a project (jira/team.ts): the setting first, then what was learned, then the team most of its recent tickets have.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rankTeams, teamField, teamFieldId, TeamResolver, type TeamMemory } from './team.js';
import type { JiraField, JiraRawIssue, JiraSearchQuery } from './types.js';

const TEAM: JiraField = { id: 'customfield_10503', name: 'Team', custom: true, type: 'any', plugin: 'com.atlassian.teams:rm-teams-custom-field-team' };
const FEATURE_TEAM: JiraField = { id: 'customfield_10504', name: 'Feature Team', custom: true, type: 'array', plugin: 'com.atlassian.jira.plugin.system.customfieldtypes:multiselect' };
const FALCON = { id: 501, name: 'Falcon Team' };
const OWL = { id: 502, name: 'Owl Team' };
const issue = (key: string, team: unknown): JiraRawIssue => ({ key, fields: { customfield_10503: team } });

function memory(): TeamMemory & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return { data, get: (k) => data[k], update: (k, v) => void (data[k] = v) };
}

function rig(o: { issues?: JiraRawIssue[]; setting?: Record<string, unknown>; fail?: boolean; fields?: JiraField[]; mem?: TeamMemory } = {}) {
  const searches: JiraSearchQuery[] = [];
  const jira = {
    baseUrl: () => 'https://alpha.example.net/jira',
    fields: async () => o.fields ?? [FEATURE_TEAM, TEAM],
    search: async (q: JiraSearchQuery) => {
      searches.push(q);
      if (o.fail) throw new Error('HTTP 500');
      return { startAt: 0, maxResults: q.maxResults ?? 50, total: o.issues?.length ?? 0, issues: o.issues ?? [] };
    },
  };
  const mem = o.mem ?? memory();
  return { r: new TeamResolver({ jira, setting: () => o.setting, memory: mem, now: () => 1_000 }), searches, mem };
}

test('the Team field is the Advanced Roadmaps one (never "Feature Team"); a plain custom "Team" of type any also counts', () => {
  assert.equal(teamField([FEATURE_TEAM, TEAM])?.id, 'customfield_10503');
  assert.equal(teamField([FEATURE_TEAM, { id: 'customfield_9', name: 'Team', custom: true, type: 'any' }])?.id, 'customfield_9');
  assert.equal(teamField([FEATURE_TEAM, { id: 'customfield_9', name: 'Team', custom: true, type: 'string' }]), undefined);
});

test('derived from sister tickets: the most frequent team, a tie to the most recent, remembered with the ticket it came from', async () => {
  const { r, searches, mem } = rig({ issues: [issue('ACME-2084', FALCON), issue('ACME-2080', OWL), issue('ACME-2070', FALCON), issue('ACME-2060', null)] });
  assert.deepEqual(await r.forProject('acme'), { id: '501', name: 'Falcon Team', source: 'derived', from: 'ACME-2084' });
  assert.equal(searches[0]!.jql, 'project = ACME AND cf[10503] is not EMPTY ORDER BY created DESC');
  assert.deepEqual(searches[0]!.fields, ['customfield_10503']);
  assert.equal(searches[0]!.maxResults, 25);
  // a tie (one each): the newest wins
  assert.equal(rankTeams([issue('A-3', OWL), issue('A-2', FALCON)], 'customfield_10503')[0]!.name, 'Owl Team');
  // remembered per host and project: the next ask reads no ticket
  const again = rig({ mem, fail: true });
  assert.deepEqual(await again.r.forProject('ACME'), { id: '501', name: 'Falcon Team', source: 'learned', from: 'ACME-2084' });
  assert.equal(again.searches.length, 0);
  assert.ok(Object.keys((mem.get('jobs.jira.teams.learned') ?? {}) as object).includes('alpha.example.net|ACME'));
});

test('the setting wins over what was learned and over the sister tickets; a learned team wins over the sister tickets', async () => {
  const { r, mem } = rig({ issues: [issue('ACME-1', OWL)] });
  await r.learn('ACME', { id: '501', name: 'Falcon Team' }, 'ACME-9');
  assert.deepEqual(await r.forProject('ACME'), { id: '501', name: 'Falcon Team', source: 'learned', from: 'ACME-9' });
  const set = rig({ mem, issues: [issue('ACME-1', OWL)], setting: { acme: { id: 40300, name: 'Hawk Team' } } });
  assert.deepEqual(await set.r.forProject('ACME'), { id: '40300', name: 'Hawk Team', source: 'setting' });
  // a bare id in the setting takes its name from the teams in use
  const bare = rig({ issues: [issue('X-1', OWL)], setting: { ACME: '502' } });
  assert.deepEqual(await bare.r.forProject('ACME'), { id: '502', name: 'Owl Team', source: 'setting' });
});

test('nothing found, a failed search, no Team field: undefined, never a throw', async () => {
  assert.equal(await rig({ issues: [] }).r.forProject('ACME'), undefined);
  assert.equal(await rig({ fail: true }).r.forProject('ACME'), undefined);
  assert.equal(await rig({ fields: [FEATURE_TEAM], issues: [issue('ACME-1', FALCON)] }).r.forProject('ACME'), undefined);
  assert.deepEqual(await rig({ fail: true }).r.known(), []);
});

test('a team named by the person is found by name or id among the teams in use; a bare number is taken as an id', async () => {
  const { r, searches } = rig({ issues: [issue('A-1', FALCON), issue('B-1', OWL), issue('C-1', OWL)] });
  assert.deepEqual(await r.named('falcon team'), { id: '501', name: 'Falcon Team' });
  assert.deepEqual(await r.named('502'), { id: '502', name: 'Owl Team' });
  assert.deepEqual(await r.named('555'), { id: '555', name: '555' });
  assert.equal(await r.named('Nobody'), undefined);
  // two teams of one name: neither is picked for the person; the id decides
  const TWIN = { id: '777', name: 'Falcon Team' };
  const two = rig({ issues: [issue('A-1', FALCON), issue('B-1', TWIN)] });
  await assert.rejects(two.r.named('Falcon Team'), /2 teams are called "Falcon Team" \(ids 501, 777\): give the id/);
  assert.deepEqual(await two.r.named('777'), TWIN);
  // the teams could not be read: not "no such team"
  await assert.rejects(rig({ fail: true }).r.named('Falcon Team'));
  assert.deepEqual(await rig({ fail: true }).r.named('501'), { id: '501', name: '501' });
  assert.equal(searches[0]!.jql, 'cf[10503] is not EMPTY ORDER BY updated DESC');
  assert.equal(searches[0]!.maxResults, 200);
  assert.equal(searches.length, 1, 'the teams in use are read once');
});

test('a failed read of the fields is asked again; an answer (also "there is none") is kept', async () => {
  let calls = 0;
  const jira = { baseUrl: () => 'https://jira.example.test', fields: async (): Promise<JiraField[]> => {
    calls += 1;
    if (calls === 1) throw new Error('503');
    return [];
  } };
  assert.equal(await teamFieldId(jira), undefined);
  assert.equal(await teamFieldId(jira), undefined);
  assert.equal(await teamFieldId(jira), undefined);
  assert.equal(calls, 2);
});
