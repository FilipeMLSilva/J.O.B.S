// The coordinator. A change event reaches every dependant, in one place, and the next call uses the new value.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DefaultHost } from '../githubHost.js';
import { FakeClock, FakeTimers, ScriptedSidecar } from '../inbox/fakePorts.js';
import { FakeBoard, FakeFocus, MemoryFeedStore } from '../inbox/feedFakes.js';
import { FeedEngine } from '../inbox/feedEngine.js';
import { RateLimitError, type DiffAnswer, type PrFeedPort } from '../inbox/feedTypes.js';
import { RefreshController } from '../viewers/refresh.js';
import { Coalescer, credentialOfSecret, kindsOf, LiveReload, type ChangeKind, type ReloadPorts, type ReloadViewer } from './reload.js';
import { LiveSettings } from './liveSettings.js';
import { GhRepoResolver } from './ticketSource.js';
import type { CommandRunner } from './ports.js';

const calls = (): { log: string[]; ports: ReloadPorts } => {
  const log: string[] = [];
  const viewer = (name: string): ReloadViewer => ({ reset: () => void log.push(`${name}.reset`), refresh: () => void log.push(`${name}.refresh`), redraw: () => void log.push(`${name}.redraw`) });
  return {
    log,
    ports: {
      feed: {
        rearm: () => void log.push('feed.rearm'),
        reconfigure: async (c) => void log.push(`feed.reconfigure ${JSON.stringify(c)}`),
        poll: async () => void log.push('feed.poll'),
        redraw: () => void log.push('feed.redraw'),
      },
      viewers: [viewer('prs'), viewer('tickets')],
      defaultHost: { reset: () => void log.push('host.reset') },
      prServices: { reset: () => void log.push('prServices.reset') },
      github: { resetCredentials: (h) => void log.push(`github.reset ${h ?? '*'}`), whoami: async () => 'alice-dev' },
      connector: { restart: () => void log.push('connector.restart') },
      models: { refresh: () => void log.push('models.refresh') },
      contextBar: { refresh: () => void log.push('context.refresh') },
      signal: (t) => void log.push(`signal ${t}`),
    },
  };
};

test('kindsOf: each setting maps to what depends on it', () => {
  const only = (...sections: string[]): ChangeKind[] => kindsOf((s) => sections.some((x) => s === x || s.startsWith(`${x}.`) || x.startsWith(`${s}.`)));
  assert.deepEqual(only('jobs.repo'), ['repo']);
  assert.deepEqual(only('jobs.github.host'), ['host']);
  assert.deepEqual(only('github-enterprise.uri'), ['host']);
  assert.deepEqual(only('http.proxy'), ['network']);
  assert.deepEqual(only('jobs.jira.projectKey'), ['jira']);
  assert.deepEqual(only('jobs.confluence.url'), ['confluence']);
  assert.deepEqual(only('jobs.atlassian.callTimeoutSeconds'), ['connector']);
  assert.deepEqual(only('jobs.inbox.focusedMinutes'), ['cadence']);
  assert.deepEqual(only('jobs.prs.ignore'), ['ignore']);
  assert.deepEqual(only('jobs.tickets.ignore'), ['ignore']);
  assert.deepEqual(only('jobs.models.light'), ['models']);
  assert.deepEqual(only('jobs.handoff.chatMode'), ['read-on-use']);
  assert.deepEqual(only('editor.fontSize'), []);
});

test('a cadence change re-arms the Inbox timer and nothing else; the line says Settings applied', async () => {
  const { log, ports } = calls();
  await new LiveReload(ports).settingsChanged(['cadence']);
  assert.deepEqual(log, ['feed.rearm', 'signal Settings applied']);
});

test('a host change: detection, credentials, ETags, the feed and both viewers all forget; then they read again', async () => {
  const { log, ports } = calls();
  await new LiveReload(ports).settingsChanged(['host']);
  assert.deepEqual(log, [
    'host.reset',
    'github.reset *',
    'prServices.reset',
    'feed.reconfigure {"host":true}',
    'prs.reset',
    'prs.refresh',
    'tickets.reset',
    'tickets.refresh',
    'feed.poll',
    'signal Settings applied',
  ]);
});

test('a connector setting restarts the connector once; an ignore change redraws without a request', async () => {
  const a = calls();
  await new LiveReload(a.ports).settingsChanged(['connector']);
  assert.equal(a.log.filter((l) => l === 'connector.restart').length, 1);
  assert.ok(a.log.includes('feed.reconfigure {"failures":true,"jira":true}'));
  const b = calls();
  await new LiveReload(b.ports).settingsChanged(['ignore']);
  assert.deepEqual(b.log, ['prs.redraw', 'tickets.redraw', 'feed.redraw', 'signal Settings applied']);
});

test('a step that throws does not stop the rest (a reload never breaks what it reloads)', async () => {
  const { log, ports } = calls();
  ports.feed!.reconfigure = async () => {
    throw new Error('disk full');
  };
  const lines: string[] = [];
  await new LiveReload({ ...ports, log: (l) => lines.push(l) }).settingsChanged(['host']);
  assert.ok(log.includes('prs.refresh') && log.includes('signal Settings applied'));
  assert.match(lines.join('\n'), /reconfigure the feed failed: disk full/);
});

test('nothing changed that J.O.B.S depends on: no signal', async () => {
  const { log, ports } = calls();
  await new LiveReload(ports).settingsChanged([]);
  assert.deepEqual(log, []);
});

test('Coalescer: a burst of events is handed over once, after the last one', () => {
  const timers = new FakeTimers();
  const got: string[][] = [];
  const c = new Coalescer<string>(timers, 150, (items) => got.push(items));
  c.push('a');
  c.push('b');
  assert.equal(timers.armed.size, 1, 'one timer for the burst');
  assert.equal([...timers.armed.values()][0]!.ms, 150);
  timers.fire();
  assert.deepEqual(got, [['a', 'b']]);
  c.push('c');
  c.dispose();
  assert.equal(timers.armed.size, 0);
  assert.deepEqual(got, [['a', 'b']], 'a disposed coalescer hands nothing over');
});

// ---- the whole chain with the real parts ------------------------------------------------------------------------------------

const NO_EVENTS: DiffAnswer = { events: [], compareNeeded: [], baseline: { prs: false, tickets: false } };

test('end to end: edit jobs.repo / jobs.github.host / jobs.inbox in the settings store, deliver the event, and every dependant uses the new value', async () => {
  const values = new Map<string, unknown>([
    ['jobs.repo', 'acme/widget-api'],
    ['jobs.github.host', 'ghe.one.test'],
    ['jobs.inbox.focusedMinutes', 10],
    ['jobs.jira.projectKey', 'ABC'],
  ]);
  const live = new LiveSettings({ get: <T>(section: string, key: string): T | undefined => values.get(`${section}.${key}`) as T | undefined });
  const noGh: CommandRunner = { run: async () => ({ code: 1, stdout: '', stderr: 'no gh' }) };
  const host = new DefaultHost({ setting: () => live.githubHost(), env: () => undefined, detect: async () => undefined });
  const repos = new GhRepoResolver(noGh, undefined, () => live.repo(), host);

  const built: string[] = [];
  const polled: string[] = [];
  const clock = new FakeClock(1_000_000_000);
  const timers = new FakeTimers();
  const store = new MemoryFeedStore();
  let fail: Error | undefined;
  const feed = new FeedEngine({
    sidecar: new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': NO_EVENTS }),
    degraded: () => undefined,
    repos,
    prFeed: (h) => {
      built.push(h);
      return {
        async poll(): Promise<never> {
          polled.push(h);
          if (fail) throw fail;
          return { prs: {}, http: { etags: {} }, me: 'alice-dev', failed: [], changed: [], pollIntervalSec: undefined, stats: {} } as never;
        },
      } as unknown as PrFeedPort;
    },
    board: new FakeBoard(true, { tickets: [] }),
    store,
    clock,
    timers,
    focus: new FakeFocus(true),
    settings: () => live.feed(),
  });
  let prsLoads = 0;
  const prs = new RefreshController({ name: 'prs', load: async () => {
    prsLoads++;
  }, now: () => clock.now() });
  const reload = new LiveReload({
    feed: { rearm: () => feed.rearm(), reconfigure: (c) => feed.reconfigure(c), poll: () => feed.refresh({ manual: false }), redraw: () => undefined },
    viewers: [{ reset: () => prs.reset(), refresh: () => void prs.trigger('manual'), redraw: () => undefined }],
    defaultHost: host,
    signal: () => undefined,
  });

  feed.start();
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual(built, ['ghe.one.test']);
  assert.equal([...timers.armed.values()][0]!.ms, 10 * 60_000);

  // The first host starts failing with a rate limit: a backoff is persisted and the viewer is waiting.
  fail = new RateLimitError('HTTP 403: rate limit', undefined, 403);
  await feed.refresh({ manual: true });
  await prs.trigger('manual');
  assert.ok(store.saved!.backoff.until > clock.now());

  // The person fixes the host AND shortens the cadence in settings.
  values.set('jobs.github.host', 'ghe.two.test');
  values.set('jobs.inbox.focusedMinutes', 2);
  fail = undefined;
  await reload.settingsChanged(kindsOf((s) => s === 'jobs.github.host' || s === 'jobs.inbox'));

  assert.deepEqual(built, ['ghe.one.test', 'ghe.two.test'], 'the next poll was made for the new host');
  assert.equal(polled.at(-1), 'ghe.two.test');
  assert.equal(await repos.resolveRepo(), 'ghe.two.test/acme/widget-api');
  assert.deepEqual(store.saved!.backoff, { attempts: 0, until: 0 }, 'the persisted backoff was cleared by the fix');
  assert.equal(prs.state.failed, undefined, 'and the viewer shows no failure');
  assert.equal(prs.state.waitUntil, undefined);
  assert.ok(prsLoads >= 2, 'the viewer read again at once');
  assert.equal([...timers.armed.values()].at(-1)!.ms, 2 * 60_000, 'the timer runs on the new cadence');
  assert.equal(timers.armed.size, 1);
});

// ---- credentials ------------------------------------------------------------------------------------------------------------

test('a GitHub credential change: logins, ETags, the feed and the viewers forget, then the signal names the account', async () => {
  const { log, ports } = calls();
  ports.hostNow = async () => 'ghe.one.test';
  ports.github!.whoami = async (h) => (log.push(`whoami ${h}`), 'bob-dev');
  await new LiveReload(ports).credentialsChanged('github');
  assert.deepEqual(log, [
    'host.reset',
    'github.reset *',
    'prServices.reset',
    'feed.reconfigure {"credentials":true}',
    'whoami ghe.one.test',
    'prs.reset',
    'prs.refresh',
    'tickets.reset',
    'tickets.refresh',
    'feed.poll',
    'signal Signed in as bob-dev',
  ]);
});

test('a GitHub credential change when nobody can be asked still resets everything and says so plainly', async () => {
  const { log, ports } = calls();
  ports.hostNow = async () => 'ghe.one.test';
  ports.github!.whoami = async () => {
    throw new Error('No GitHub credential for ghe.one.test.');
  };
  await new LiveReload(ports).credentialsChanged('github');
  assert.ok(log.includes('prs.refresh'));
  assert.equal(log.at(-1), 'signal GitHub credential changed');
});

test('a Jira credential change restarts the connector and clears the Jira failure state; the GitHub side is left alone', async () => {
  const { log, ports } = calls();
  await new LiveReload(ports).credentialsChanged('jira');
  assert.deepEqual(log, ['connector.restart', 'feed.reconfigure {"jira":true}', 'prs.reset', 'prs.refresh', 'tickets.reset', 'tickets.refresh', 'feed.poll', 'signal Jira credential applied']);
});

test('end to end: a new token in the credential source is what the NEXT request carries, and a persisted backoff is gone', async () => {
  const { GitHubClient } = await import('../github/client.js');
  const { CredentialChain } = await import('../github/credentials.js');
  const { HttpClient } = await import('../github/http.js');
  let token = 'old-token';
  const seen: string[] = [];
  let login = 'alice-dev';
  const gh = new GitHubClient({
    http: new HttpClient({
      sleep: async () => undefined,
      transport: {
        send: async (req) => {
          seen.push(req.headers?.authorization ?? '');
          return { status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ login }) };
        },
      },
    }),
    credentials: new CredentialChain([{ name: 'secret', get: async () => token }]),
  });
  assert.equal(await gh.whoami('ghe.one.test'), 'alice-dev');
  token = 'new-token';
  login = 'bob-dev';

  const store = new MemoryFeedStore();
  const clock = new FakeClock(1_000_000_000);
  let limited: Error | undefined = new RateLimitError('HTTP 403: rate limit', undefined, 403);
  const feed = new FeedEngine({
    sidecar: new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': NO_EVENTS }),
    degraded: () => undefined,
    repos: new GhRepoResolver({ run: async () => ({ code: 1, stdout: '', stderr: '' }) }, undefined, 'ghe.one.test/acme/widget-api'),
    prFeed: () => ({ poll: async () => { if (limited) throw limited; return { prs: {}, http: { etags: {} }, me: 'bob-dev', failed: [], changed: [], stats: {} } as never; } }) as unknown as PrFeedPort,
    board: new FakeBoard(true, { tickets: [] }),
    store,
    clock,
    timers: new FakeTimers(),
    focus: new FakeFocus(true),
    settings: () => ({ focusedMinutes: 10, unfocusedMinutes: 30, sound: false, projectKey: 'ABC' }),
  });
  await feed.refresh({ manual: true });
  assert.ok(store.saved!.backoff.until > clock.now());
  const signals: string[] = [];
  const reload = new LiveReload({
    github: gh,
    hostNow: async () => 'ghe.one.test',
    feed: { rearm: () => feed.rearm(), reconfigure: (c) => feed.reconfigure(c), poll: () => feed.refresh({ manual: false }), redraw: () => undefined },
    signal: (t) => void signals.push(t),
  });
  limited = undefined;
  await reload.credentialsChanged('github');
  assert.equal(seen.at(-1), 'Bearer new-token', 'the next request carries the new token');
  assert.deepEqual(signals, ['Signed in as bob-dev']);
  assert.deepEqual(store.saved!.backoff, { attempts: 0, until: 0 }, 'a fix shows on the next refresh, not 30 minutes later');
  assert.equal(feed.view.errors.prs, undefined);
});

test('credentialOfSecret: the GitHub token key and the Jira / Atlassian secret keys are told apart; anything else is not ours', () => {
  assert.equal(credentialOfSecret('jobs.github.pat.ghe.example.test'), 'github');
  assert.equal(credentialOfSecret('jobs.secret.jira_personal_token'), 'jira');
  assert.equal(credentialOfSecret('jobs.secret.servicenow-client-secret'), undefined, 'the ServiceNow client resets itself; it is not a Jira credential');
  assert.equal(credentialOfSecret('jobs.secret.confluence-token'), 'confluence');
  assert.equal(credentialOfSecret('some.other.extension.key'), undefined);
});

test('the changed-at time reaches the connector, so a connector that connected AFTER the change is not restarted again', async () => {
  const { log, ports } = calls();
  ports.connector = { restart: (at) => void log.push(`connector.restart ${at}`) };
  await new LiveReload(ports).credentialsChanged('jira', 1234);
  await new LiveReload(ports).mcpConfigChanged(5678);
  await new LiveReload(ports).settingsChanged(['connector'], 91011);
  assert.deepEqual(log.filter((l) => l.startsWith('connector')), ['connector.restart 1234', 'connector.restart 5678', 'connector.restart 91011']);
  assert.ok(log.includes('signal Jira connector config applied'));
});

test('an edit of mcp.json restarts the connector, clears the Jira failure and reads the board again', async () => {
  const { log, ports } = calls();
  await new LiveReload(ports).mcpConfigChanged();
  assert.deepEqual(log, ['connector.restart undefined', 'feed.reconfigure {"jira":true}', 'prs.reset', 'prs.refresh', 'tickets.reset', 'tickets.refresh', 'feed.poll', 'signal Jira connector config applied'].map((l) => (l === 'connector.restart undefined' ? 'connector.restart' : l)));
});

// ---- models, the context meter and the signal -------------------------------------------------------------------------------

test('a model list change: selection runs again, the meter is redrawn, and the signal names the roles that moved (quiet when none did)', async () => {
  const { log, ports } = calls();
  ports.models = { refresh: async () => ['summarize now Haiku 5.5'] };
  await new LiveReload(ports).modelsChanged();
  assert.deepEqual(log, ['context.refresh', 'signal Models updated: summarize now Haiku 5.5']);

  const quiet = calls();
  quiet.ports.models = { refresh: async () => [] };
  await new LiveReload(quiet.ports).modelsChanged();
  assert.deepEqual(quiet.log, ['context.refresh'], 'no signal when no role changed');
});

test('a jobs.models / jobs.context setting change refreshes the models and the meter once each', async () => {
  const { log, ports } = calls();
  ports.models = { refresh: async () => (log.push('models.refresh'), []) };
  await new LiveReload(ports).settingsChanged(['models', 'context']);
  assert.equal(log.filter((l) => l === 'models.refresh').length, 1);
  assert.equal(log.filter((l) => l === 'context.refresh').length, 1);
});

test('the one visible signal is a brief status-bar line: never a modal, never a toast to dismiss; every listener goes through one place', () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const text = fs.readFileSync(path.join(__dirname, 'reloadVscode.ts'), 'utf8');
  assert.match(text, /setStatusBarMessage\(.*, 4000\)/, 'a few seconds, then it clears itself');
  assert.doesNotMatch(text, /show(Information|Warning|Error)Message|modal:\s*true/);
  for (const listener of ['onDidChangeConfiguration', 'secrets.onDidChange', 'onDidChangeSessions', 'onDidChangeChatModels', 'watchFileChange']) assert.ok(text.includes(listener), `${listener} is wired`);
});

test('a Confluence setting or token change resets the Confluence client only: no connector restart, no feed, no GitHub', async () => {
  const { log, ports } = calls();
  ports.confluence = { reset: () => void log.push('confluence.reset') };
  await new LiveReload(ports).settingsChanged(['confluence']);
  await new LiveReload(ports).credentialsChanged('confluence');
  assert.deepEqual(log, ['confluence.reset', 'signal Settings applied', 'confluence.reset', 'signal Confluence credential applied']);
});

test('a proxy change resets the Confluence client as well as the Jira one', async () => {
  const { log, ports } = calls();
  ports.confluence = { reset: () => void log.push('confluence.reset') };
  await new LiveReload(ports).settingsChanged(['network']);
  assert.ok(log.includes('confluence.reset'));
});
