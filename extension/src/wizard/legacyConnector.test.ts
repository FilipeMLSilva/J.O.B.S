// The retired `uvx mcp-atlassian` entry in J.O.B.S's own mcp.json is migrated (its addresses fill the empty settings, never overwrite) and
// removed (every other server and input kept), by the Jira and Confluence saves and by Verify.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeFsPort } from './fakePorts.js';
import type { SettingsStore } from './settingsModel.js';
import { migrateLegacyConnector, readLegacyConnector, removeLegacyConnector } from './legacyConnector.js';

const PATH = '/store/mcp.json';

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

const OLD = {
  command: '/u/uvx',
  args: ['mcp-atlassian'],
  env: { JIRA_URL: 'https://atc.example.test/jira', CONFLUENCE_URL: 'https://atc.example.test', JIRA_PERSONAL_TOKEN: '${input:atlassian-token}', CONFLUENCE_PERSONAL_TOKEN: '${input:atlassian-confluence-token}' },
};
const tokenInput = (id: string) => ({ id, type: 'promptString', description: 'x', password: true });

test('the entry and its token inputs go; another server, an input it uses and other keys stay', async () => {
  const fs = new FakeFsPort();
  const other = { command: 'node', args: ['x.js'], env: { TOKEN: '${input:other}' } };
  fs.seed(PATH, JSON.stringify({ servers: { atlassian: OLD, other }, inputs: [tokenInput('atlassian-token'), tokenInput('atlassian-confluence-token'), tokenInput('other')], extra: 1 }));
  assert.equal(await removeLegacyConnector(fs, PATH), true);
  const after = JSON.parse(fs.files.get(PATH)!);
  assert.deepEqual(after.servers, { other });
  assert.deepEqual(after.inputs.map((i: { id: string }) => i.id), ['other']);
  assert.equal(after.extra, 1);
  assert.equal(await removeLegacyConnector(fs, PATH), false, 'nothing left to remove');
});

test('a token input another server still refers to is kept; with nothing left the file is empty, not deleted', async () => {
  const fs = new FakeFsPort();
  fs.seed(PATH, JSON.stringify({ servers: { atlassian: OLD, mine: { env: { T: '${input:atlassian-token}' } } }, inputs: [tokenInput('atlassian-token')] }));
  await removeLegacyConnector(fs, PATH);
  assert.deepEqual(JSON.parse(fs.files.get(PATH)!).inputs.map((i: { id: string }) => i.id), ['atlassian-token']);

  const only = new FakeFsPort();
  only.seed(PATH, JSON.stringify({ servers: { atlassian: OLD }, inputs: [tokenInput('atlassian-token')] }));
  await removeLegacyConnector(only, PATH);
  assert.deepEqual(JSON.parse(only.files.get(PATH)!), { servers: {}, inputs: [] });
});

test('migration fills only empty settings from the entry, then removes it; without a settings store nothing is touched', async () => {
  const fs = new FakeFsPort();
  fs.seed(PATH, JSON.stringify({ servers: { atlassian: OLD }, inputs: [] }));
  assert.deepEqual(await readLegacyConnector(fs, PATH), { jiraUrl: 'https://atc.example.test/jira', confluenceUrl: 'https://atc.example.test', separateConfluenceToken: true });

  const untouched = await migrateLegacyConnector(fs, PATH, undefined);
  assert.equal(untouched.removed, false);
  assert.ok(JSON.parse(fs.files.get(PATH)!).servers.atlassian, 'kept: its addresses would be lost');

  const settings = new MapSettings();
  settings.values.set('jobs.jira.url', 'https://jira.mine.test');
  const m = await migrateLegacyConnector(fs, PATH, settings);
  assert.equal(m.removed, true);
  assert.equal(settings.values.get('jobs.jira.url'), 'https://jira.mine.test', 'a set Jira address is never overwritten');
  assert.equal(settings.values.get('jobs.confluence.url'), 'https://atc.example.test');
  assert.deepEqual(m.moved, ['jobs.confluence.url = https://atc.example.test']);
  assert.equal(JSON.parse(fs.files.get(PATH)!).servers.atlassian, undefined);
});

test('an unreadable file or one without the entry is left alone', async () => {
  const fs = new FakeFsPort();
  fs.seed(PATH, '{ not json');
  assert.equal((await migrateLegacyConnector(fs, PATH, new MapSettings())).removed, false);
  assert.equal(fs.files.get(PATH), '{ not json');
  assert.equal(fs.writes.length, 0);
});
