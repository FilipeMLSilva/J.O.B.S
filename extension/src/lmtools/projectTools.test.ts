// The Projects step: three links make a project, its board and page fill what they did not say, and the answer says which token or
// sign-in is still needed. A per-host token goes to its own box.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SETUP_TOOLS, type SetupToolDeps } from './setupTools.js';
import { entryOf, PROJECTS_SETTING, setCardProjects } from './projectTools.js';
import type { SettingDef, SettingsStore } from '../wizard/settingsModel.js';
import { agentStepState, missingProjectTokens, type GuidedFacts } from '../wizard/guidedSteps.js';

class MapSettings implements SettingsStore {
  values = new Map<string, unknown>();
  read(key: string) {
    return { value: this.values.get(key), userSet: this.values.has(key), overridden: false };
  }
  async write(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
  }
}

const DEFS: SettingDef[] = [
  { key: PROJECTS_SETTING, schema: { type: 'array', items: { type: 'object' } }, editor: 'json', title: 'Projects', description: '', group: 'connections' },
  { key: 'jobs.jira.url', schema: { type: 'string' }, editor: 'string', title: 'Jira', description: '', group: 'connections' },
];

const BOARD = 'https://jira.beta.example.net/secure/RapidBoard.jspa?rapidView=90305&view=planning';
const REPO = 'https://beta-github.example.net/widgets/widget-app';
const PAGE = 'https://confluence.beta.example.net/pages/viewpage.action?pageId=77';

function deps(store: MapSettings, opts: { secrets?: string[]; captured?: string[]; gh?: string[]; boardKeys?: string[]; space?: string } = {}): SetupToolDeps {
  return {
    defs: DEFS,
    store,
    secrets: { has: async (id) => (opts.secrets ?? []).includes(id), capture: async (id) => (opts.captured?.push(id), true) },
    verify: async () => [],
    instructions: async () => undefined,
    guideline: async () => '',
    projects: { boardProjects: async () => opts.boardKeys ?? [], spaceOfPage: async () => opts.space, ghHosts: async () => opts.gh ?? [] },
    trace: () => undefined,
  };
}
const tool = (name: string) => SETUP_TOOLS.find((t) => t.name === name)!;

test('jobsSetupProject saves the project from the links, fills its project and space from the instance, and lists the token and gh sign-in it still needs', async () => {
  const store = new MapSettings();
  store.values.set('jobs.jira.url', 'https://alpha.example.net/jira');
  const out = await tool('jobs_setupProject').run({ name: 'Widget', jira: BOARD, github: [REPO], confluence: PAGE }, deps(store, { boardKeys: ['WIDG'], space: 'widgets' }));
  assert.deepEqual(store.values.get(PROJECTS_SETTING), [
    { name: 'Widget', jiraUrl: 'https://jira.beta.example.net', jiraProjects: ['WIDG'], board: 90305, repos: ['beta-github.example.net/widgets/widget-app'], confluenceUrl: 'https://confluence.beta.example.net', confluenceSpaces: ['widgets'] },
  ]);
  assert.match(out, /project WIDG \(from board 90305\)/);
  assert.match(out, /jobsSetupSecret with which "jira" and host "jira\.beta\.example\.net"/);
  assert.match(out, /which "confluence" and host "confluence\.beta\.example\.net"/);
  assert.match(out, /gh auth login --hostname beta-github\.example\.net/);
});

test('with the tokens stored and gh signed in, nothing else is asked; a second call merges into the same project', async () => {
  const store = new MapSettings();
  const ready = { secrets: ['jira-token@jira.beta.example.net', 'confluence-token@confluence.beta.example.net'], gh: ['beta-github.example.net'] };
  await tool('jobs_setupProject').run({ name: 'Widget', jira: `${BOARD}&selectedIssue=WIDG-1`, github: [REPO] }, deps(store, ready));
  const out = await tool('jobs_setupProject').run({ name: 'Widget', jira: `${BOARD}&selectedIssue=WIDG-1`, github: ['https://beta-github.example.net/widgets/other'], confluence: 'https://confluence.beta.example.net/display/widgets/Home' }, deps(store, ready));
  assert.match(out, /Nothing else is needed/);
  const saved = store.values.get(PROJECTS_SETTING) as { repos: string[]; confluenceSpaces: string[] }[];
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0]!.repos, ['beta-github.example.net/widgets/widget-app', 'beta-github.example.net/widgets/other']);
  assert.deepEqual(saved[0]!.confluenceSpaces, ['widgets']);
});

test('a board the instance cannot name (no token yet) asks for the project key; given, it is used', async () => {
  const store = new MapSettings();
  const out = await tool('jobs_setupProject').run({ jira: BOARD }, deps(store));
  assert.match(out, /Still not known: the Jira project key/);
  assert.deepEqual(entryOf({ jira: BOARD, projectKey: 'widg' }).entry.jiraProjects, ['WIDG']);
  assert.match(await tool('jobs_setupProject').run({ github: ['not a link'] }, deps(store)), /Refused/);
});

test('jobsSetupSecret with a host keeps the token for that host alone', async () => {
  const captured: string[] = [];
  const store = new MapSettings();
  assert.match(await tool('jobs_setupSecret').run({ which: 'jira', host: 'https://jira.beta.example.net/' }, deps(store, { captured })), /jira token for jira\.beta\.example\.net is stored/);
  await tool('jobs_setupSecret').run({ which: 'confluence', host: 'confluence.beta.example.net' }, deps(store, { captured }));
  await tool('jobs_setupSecret').run({ which: 'jira' }, deps(store, { captured }));
  assert.deepEqual(captured, ['jira-token@jira.beta.example.net', 'confluence-token@confluence.beta.example.net', 'atlassian-token']);
  assert.match(await tool('jobs_setupSecret').run({ which: 'jira', host: 'not a host!' }, deps(store, { captured })), /Refused/);
});

test('the Projects step: pending with none, needs you while a host has no token, done when every address has one', async () => {
  const projects = [{ name: 'Widget', jiraUrl: 'https://jira.beta.example.net', jiraProjects: ['WIDG'], repos: [], confluenceUrl: 'https://alpha.example.net/confluence' }];
  const facts = (value: unknown, missing: string[]): GuidedFacts => ({
    read: (k) => ({ value: k === PROJECTS_SETTING ? value : undefined, userSet: false }),
    tokens: { jira: true, confluence: false },
    projectTokensMissing: missing,
    budget: false,
    aws: false,
    skips: new Set(),
    checks: {},
    saved: { mode: false, memory: false },
  });
  assert.equal(agentStepState('projects', facts([], [])).state, 'pending');
  assert.equal(agentStepState('projects', facts(projects, ['jira.beta.example.net'])).state, 'needs');
  assert.equal(agentStepState('projects', facts(projects, [])).state, 'done');
  const has = async (id: string): Promise<boolean> => ['jira-token@jira.beta.example.net', 'atlassian-token'].includes(id);
  assert.deepEqual(await missingProjectTokens([{ ...projects[0]!, board: 0, confluenceSpaces: [] }], has, { jira: 'https://alpha.example.net/jira', confluence: 'https://alpha.example.net/confluence' }), []);
  assert.deepEqual(await missingProjectTokens([{ ...projects[0]!, board: 0, confluenceSpaces: [], confluenceUrl: 'https://confluence.beta.example.net' }], has, { jira: 'https://alpha.example.net/jira', confluence: '' }), ['confluence.beta.example.net']);
});

test('A-2: an address change to a saved project is stated on the card and in the answer as "replaces <old> with <new>"; a new project or an unchanged address says nothing', async () => {
  const store = new MapSettings();
  store.values.set('jobs.jira.url', 'https://alpha.example.net/jira');
  await tool('jobs_setupProject').run({ name: 'Widget', jira: BOARD, github: [REPO] }, deps(store, { boardKeys: ['WIDG'] }));
  setCardProjects(() => store.read(PROJECTS_SETTING).value);
  try {
    const moved = { name: 'Widget', jira: 'https://jira.gamma.example.net/secure/RapidBoard.jspa?rapidView=7' };
    const card = tool('jobs_setupProject').confirmation!(moved);
    assert.match(card.message, /replaces its Jira address https:\/\/jira\.beta\.example\.net with https:\/\/jira\.gamma\.example\.net/);
    const same = tool('jobs_setupProject').confirmation!({ name: 'Widget', jira: BOARD });
    assert.doesNotMatch(same.message, /replaces/);
    const fresh = tool('jobs_setupProject').confirmation!({ name: 'Other', jira: moved.jira });
    assert.doesNotMatch(fresh.message, /replaces/);
    const out = await tool('jobs_setupProject').run(moved, deps(store));
    assert.match(out, /replaces its Jira address https:\/\/jira\.beta\.example\.net with https:\/\/jira\.gamma\.example\.net/);
  } finally {
    setCardProjects(undefined);
  }
});
