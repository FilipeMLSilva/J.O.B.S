// The Scaffold Agent chat: its exact titles, its opening sequence, its prompt, and the three tools (through the guarded entry the host uses).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OpenPorts } from '../handoff/chat.js';
import { invokeGuarded, LM_TOOLS, DISPATCH_ONLY_TOOLS, type LmToolDef, type LmToolDeps } from '../lmtools/core.js';
import { isOpenedTitle } from '../chats/sessionState.js';
import { RosterEngine, type RosterHost, type RosterSidecar } from './engine.js';
import { FakeFs } from './fakePorts.js';
import { AGENT_LINE_BUDGET, getScaffoldPort, openScaffoldChat, scaffoldPrompt, scaffoldTitle, setScaffoldPort, type ScaffoldToolPort } from './scaffold.js';

// ------------------------------------------------------------------------------------------------ the title and the prompt

test('the chat title is exact in both forms, and the History matcher accepts it', () => {
  assert.equal(scaffoldTitle('widget-api'), 'Scaffold Agent - widget-api');
  assert.equal(scaffoldTitle('widget-api', 'Review'), 'Scaffold Agent - widget-api - Review');
  assert.equal(scaffoldTitle('acme/web', '  Commit   and push '), 'Scaffold Agent - acme/web - Commit and push', 'the action is one tidy line');
  assert.equal(scaffoldTitle('acme/web', ''), 'Scaffold Agent - acme/web', 'an empty action is the short form');
  assert.equal(scaffoldTitle('acme/web', '   '), 'Scaffold Agent - acme/web');
  for (const t of [scaffoldTitle('acme/web'), scaffoldTitle('acme/web', 'Review')]) assert.equal(isOpenedTitle(t), true, t);
});

test('the opening prompt: its first line is the title, it names the tools and the length budget, and it has the chat call jobsCheckAgent after the write and every edit (never a count it did not get)', () => {
  for (const action of [undefined, 'Review']) {
    const p = scaffoldPrompt('acme/web', action);
    assert.equal(p.split('\n')[0], scaffoldTitle('acme/web', action));
    assert.match(p, /jobsAgentFacts/);
    assert.match(p, /jobsWriteAgent/);
    assert.match(p, new RegExp(`under ${AGENT_LINE_BUDGET} lines`));
    assert.match(p, /role, its scope, a never-list and a few short examples/);
    assert.match(p, /study the repository|Study the repository/);
    // The chat calls jobsCheckAgent after the write and after EVERY edit, and relays the tool's answer (no "not available yet" any more)
    assert.match(p, /jobsCheckAgent/);
    assert.match(p, /right after you write the file, and again after EVERY edit/);
    assert.match(p, /Relay its answer as it is/);
    assert.match(p, /never print a count of checks it did not return/);
    assert.match(p, /say plainly which steps it says have no checks/);
    assert.doesNotMatch(p, /checks are not available yet/);
    assert.ok(!/\b\d+\s*\/\s*\d+\b/.test(p) && !/\b\d+ checks\b/.test(p), 'no count of checks is printed');
  }
  assert.match(scaffoldPrompt('acme/web', 'Review'), /for the "Review" step/);
  assert.ok(!/for the ".*" step of/.test(scaffoldPrompt('acme/web')));
});

// ------------------------------------------------------------------------------------------------ the opener

function ports(over: Partial<OpenPorts> = {}): { p: OpenPorts; calls: { command: string; args: unknown[] }[]; toasts: string[] } {
  const calls: { command: string; args: unknown[] }[] = [];
  const toasts: string[] = [];
  const p: OpenPorts = {
    exec: async (command, ...args) => void calls.push({ command, args }),
    commands: async () => [],
    clipboard: async () => undefined,
    toast: (m) => void toasts.push(m),
    sleep: async () => undefined,
    trace: () => undefined,
    ...over,
  };
  return { p, calls, toasts };
}

test('the opener follows the handoff sequence: a new chat, /rename <title>, then the prompt whose first line is the title', async () => {
  for (const action of [undefined, 'Review']) {
    const t = ports();
    const out = await openScaffoldChat(t.p, { repo: 'acme/web', ...(action ? { action } : {}) });
    const title = action ? 'Scaffold Agent - acme/web - Review' : 'Scaffold Agent - acme/web';
    assert.deepEqual([out.ok, out.title], [true, title]);
    assert.deepEqual(t.calls.map((c) => c.command), ['workbench.action.chat.newChat', 'workbench.action.chat.open', 'workbench.action.chat.open']);
    assert.deepEqual(t.calls[1]!.args, [{ query: `/rename ${title}` }]);
    const opened = t.calls[2]!.args[0] as { query: string; mode?: string };
    assert.equal(opened.query.split('\n')[0], title, 'the first line names the chat when /rename is not available');
    assert.equal(opened.mode, 'agent', 'the chat opens in Agent mode: Ask mode has no tools, so jobsAgentFacts and jobsWriteAgent could not be called');
    assert.deepEqual(t.calls[1]!.args, [{ query: `/rename ${title}` }], 'the /rename step carries no mode');
  }
});

test('the opener: a refused /rename falls back to a rename command, then to the first line; a failed open is a toast, never a throw', async () => {
  let n = 0;
  const t = ports({
    exec: async (command, ...args) => {
      n += 1;
      t.calls.push({ command, args });
      if (n === 2) throw new Error('rename refused');
    },
    commands: async () => ['workbench.action.chat.rename'],
  });
  const ok = await openScaffoldChat(t.p, { repo: 'acme/web' });
  assert.equal(ok.ok, true);
  assert.deepEqual(t.calls.map((c) => c.command), ['workbench.action.chat.newChat', 'workbench.action.chat.open', 'workbench.action.chat.rename', 'workbench.action.chat.open']);
  assert.deepEqual(t.calls[2]!.args, ['Scaffold Agent - acme/web']);
  const bad = ports({ exec: async () => { throw new Error('no chat here'); } });
  const out = await openScaffoldChat(bad.p, { repo: 'acme/web', action: 'Review' });
  assert.deepEqual([out.ok, out.error], [false, 'no chat here']);
  assert.match(bad.toasts[0]!, /could not open "Scaffold Agent - acme\/web - Review"/);
  for (const repo of ['', '  ', 'two words']) assert.equal((await openScaffoldChat(ports().p, { repo })).ok, false, JSON.stringify(repo));
});

// ------------------------------------------------------------------------------------------------ the tools

const tool = (name: string): LmToolDef => LM_TOOLS.find((t) => t.name === name)!;

function engineRig(): { engine: RosterEngine; fs: FakeFs; sidecar: RosterSidecar } {
  const fs = new FakeFs();
  const sidecar: RosterSidecar = {
    request: async <T,>() => ({ name: 'svc-agent', stack: { id: 'unhandled', signature: 'go', evidence: ['go.mod present'] }, result: { status: 'needs-commands', missing: ['test'], suggestions: {} } }) as T,
  };
  const host: RosterHost = {
    homeDir: () => '/h',
    now: () => 'now',
    repos: () => [{ name: 'acme/svc', path: '/r/svc' }],
    readMap: () => undefined,
    writeMap: async () => undefined,
    fs,
    info: () => undefined,
    warn: () => undefined,
    blanket: () => ({ on: false, suppressed: [], noSwitch: [], unsupported: [] }),
    log: () => undefined,
  };
  return { engine: new RosterEngine(host, sidecar), fs, sidecar };
}

function deps(port: ScaffoldToolPort | undefined): LmToolDeps {
  return {
    sidecar: { request: async <T,>() => ({ stopped: false }) as T },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => undefined,
    trace: () => undefined,
    scaffold: () => port,
  } as unknown as LmToolDeps;
}

test('the Scaffold tools: declared, no model call, the write is the only one that confirms; the opener and the facts are not dispatch-only, the write stays out of the read-only @jobs chat', () => {
  for (const n of ['jobs_scaffoldAgent', 'jobs_agentFacts', 'jobs_writeAgent']) {
    assert.ok(tool(n), n);
    assert.equal(tool(n).costsModelCall, false);
  }
  for (const n of ['jobs_scaffoldAgent', 'jobs_agentFacts']) assert.equal(DISPATCH_ONLY_TOOLS.has(n), false, `${n} is offered to the Setup agent in M6, so it is not dispatch-only`);
  assert.equal(DISPATCH_ONLY_TOOLS.has('jobs_writeAgent'), true, 'the free-text @jobs chat is read-only (chat.test.ts): it is never offered a write tool');
  assert.equal(tool('jobs_scaffoldAgent').confirmation, undefined);
  assert.equal(tool('jobs_agentFacts').confirmation, undefined);
  assert.ok(tool('jobs_writeAgent').confirmation, 'no write without the person\'s consent');
});

test('jobs_agentFacts is the deterministic floor: the probe text, and no model call', async () => {
  const r = engineRig();
  const port: ScaffoldToolPort = { open: async () => '', facts: (repo) => r.engine.repoFacts(repo), write: async () => '' };
  const out = await invokeGuarded(tool('jobs_agentFacts'), { repo: 'acme/svc' }, deps(port));
  assert.match(out, /Stack signature: go/);
  assert.match(out, /- go\.mod present/);
  assert.match(out, /did not detect the test command/);
  assert.match(await invokeGuarded(tool('jobs_agentFacts'), {}, deps(port)), /Needs a repo/);
});

test('jobs_scaffoldAgent opens the chat of the one opener, with the optional action, and says so', async () => {
  const seen: { repo: string; action?: string | undefined }[] = [];
  const port: ScaffoldToolPort = { open: async (repo, action) => (seen.push({ repo, action }), `Opened ${scaffoldTitle(repo, action)}`), facts: async () => '', write: async () => '' };
  assert.equal(await invokeGuarded(tool('jobs_scaffoldAgent'), { repo: 'acme/web', action: 'Review' }, deps(port)), 'Opened Scaffold Agent - acme/web - Review');
  assert.equal(await invokeGuarded(tool('jobs_scaffoldAgent'), { repo: 'acme/web' }, deps(port)), 'Opened Scaffold Agent - acme/web');
  assert.deepEqual(seen, [{ repo: 'acme/web', action: 'Review' }, { repo: 'acme/web', action: undefined }]);
  assert.match(await invokeGuarded(tool('jobs_scaffoldAgent'), {}, deps(port)), /Needs a repo/);
  assert.match(await invokeGuarded(tool('jobs_scaffoldAgent'), { repo: 'a/b' }, deps(undefined)), /not available in this window/);
});

test('without deps.scaffold the tools use the window\'s own port (the one roster/register.ts sets)', async () => {
  const mine: ScaffoldToolPort = { open: async (repo) => `window ${repo}`, facts: async () => '', write: async () => '' };
  setScaffoldPort(mine);
  try {
    assert.equal(getScaffoldPort(), mine);
    const d = deps(undefined);
    delete (d as { scaffold?: unknown }).scaffold;
    assert.equal(await invokeGuarded(tool('jobs_scaffoldAgent'), { repo: 'a/b' }, d), 'window a/b');
  } finally {
    setScaffoldPort(undefined);
  }
});
