// regression: the blanket's suppress and restore are exact inverses whatever the person had before, and the roster never
// guesses a command or re-maps on its own. (Unit tests of the same modules are beside the code in src/roster/.)
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../../src/roster/testDefaults';
import { AGENTS_KEY, applyBlanket, BLANKET_KEYS, HOOKS_KEY, INSTRUCTIONS_KEY, liftBlanket, SKILLS_KEY } from '../../src/roster/blanket';
import { FakeFs, FakeSettings, fakePaths } from '../../src/roster/fakePorts';
import { RosterEngine, type RosterHost } from '../../src/roster/engine';
import { EMPTY_MAP, serializeMap, setAgent } from '../../src/roster/map';

type Before = Record<string, unknown>;

const PRIOR_STATES: [string, Before][] = [
  ['nothing set', {}],
  ['empty objects', { [AGENTS_KEY]: {}, [SKILLS_KEY]: {}, [INSTRUCTIONS_KEY]: {}, [HOOKS_KEY]: {} }],
  ['the person\'s own folders', { [AGENTS_KEY]: { '.github/agents': true, 'team/agents': true }, [SKILLS_KEY]: { 'team/skills': true } }],
  ['a folder explicitly on that the blanket turns off', { [AGENTS_KEY]: { '~/.copilot/agents': true }, [INSTRUCTIONS_KEY]: { '~/.copilot/instructions': true } }],
  ['a folder explicitly off already', { [HOOKS_KEY]: { '~/.copilot/hooks': false, 'a/b': true } }],
  ['a key that is not ours at all', { 'chat.mcp.deniedServers': [{ serverName: 'old' }] }],
  ['everything set', { [AGENTS_KEY]: { a: true }, [SKILLS_KEY]: { b: false }, [INSTRUCTIONS_KEY]: { c: true }, [HOOKS_KEY]: { d: true }, 'chat.mcp.deniedServers': [{ serverName: 'z' }] }],
];

for (const [name, before] of PRIOR_STATES) {
  test(`blanket inverse: ${name}`, async () => {
    const s = new FakeSettings();
    for (const [k, v] of Object.entries(before)) s.values.set(k, v);
    const start = s.snapshot();
    const fs = new FakeFs();
    await applyBlanket(s, fs, fakePaths(), { now: 'n' });
    assert.notDeepEqual(s.snapshot(), start, 'the blanket changed something');
    // applying again changes nothing more
    const mid = s.snapshot();
    await applyBlanket(s, fs, fakePaths(), { now: 'n' });
    assert.deepEqual(s.snapshot(), mid);
    const r = await liftBlanket(s, fs, fakePaths());
    assert.deepEqual(r.conflicts, []);
    assert.deepEqual(s.snapshot(), start, 'exactly what the person had');
    assert.equal(fs.exists('/home/u/.jobs'), false, 'J.O.B.S leaves no folder behind');
  });
}

test('blanket: lifting twice, or lifting a blanket that was never on, writes nothing', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), { now: 'n' });
  await liftBlanket(s, fs, fakePaths());
  const writes = s.writes.length;
  const again = await liftBlanket(s, fs, fakePaths());
  assert.equal(again.wasOn, false);
  assert.equal(s.writes.length, writes);
});

// ------------------------------------------------------- the roster never guesses, never re-maps

function engineWith(scan: unknown, scaffold: (p: Record<string, unknown>) => unknown) {
  const fs = new FakeFs();
  let map: string | undefined = serializeMap(setAgent(EMPTY_MAP, 'acme/svc', 'stack-a', 'default', 'node+next+npm', 'then'));
  const host: RosterHost = {
    homeDir: () => '/h',
    now: () => 'now',
    repos: () => [{ name: 'acme/svc', path: '/r/svc' }],
    readMap: () => map,
    writeMap: async (t) => {
      map = t;
    },
    fs,
    info: () => undefined,
    warn: () => undefined,
    blanket: () => ({ on: false, suppressed: [], noSwitch: [], unsupported: [] }),
    log: () => undefined,
  };
  const sidecar = {
    request: async <T,>(method: string, params: unknown) => (method === 'roster/scan' ? scan : scaffold(params as Record<string, unknown>)) as T,
  };
  return { engine: new RosterEngine(host, sidecar), fs, mapText: () => map };
}

test('the roster never guesses a command: repoFacts says what the probe did not find, and writes nothing', async () => {
  const scan = { repos: [{ repo: 'acme/svc', exists: true, stack: { id: 'unhandled', signature: 'java+maven', evidence: [] }, probe: {} }], scan: { attributed: [], unhandled: [] } };
  const t = engineWith(scan, () => ({ name: 'svc-agent', stack: { id: 'unhandled', signature: 'java+maven', evidence: [] }, result: { status: 'needs-commands', missing: ['build', 'test'], suggestions: { build: 'mvn package' } } }));
  await t.engine.refresh();
  const facts = await t.engine.repoFacts('acme/svc');
  assert.match(facts, /did not detect the build and test command\. It never guesses one/);
  assert.match(facts, /suggestion for build: mvn package/, 'a suggestion is shown as a suggestion, never used as an answer');
  assert.equal(t.fs.readdir('/h/.copilot/agents').length, 0, 'the probe wrote nothing');
});

test('drift proposes a re-map and never re-maps by itself, however many scans', async () => {
  const scan = { repos: [{ repo: 'acme/svc', exists: true, stack: { id: 'stack-b', signature: 'terraform+aws', evidence: [] }, probe: {} }], scan: { attributed: [{ agent: 'stack-b', repos: ['acme/svc'] }], unhandled: [] } };
  const t = engineWith(scan, () => ({}));
  const before = t.mapText();
  for (let i = 0; i < 3; i += 1) {
    await t.engine.refresh();
    assert.equal(t.engine.drift()[0]?.toAgent, 'stack-b');
  }
  assert.equal(t.mapText(), before, 'the stored map is byte for byte what it was');
  assert.equal(t.engine.map().repos['acme/svc']!.agent, 'stack-a');
});
