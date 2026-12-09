// Mutation-killing tests for extension/src/roster/{engine,map,drift,agents}.ts (see mutation/REPORT.md).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REAL_DEFAULT_NAMES } from '../../src/roster/testDefaults';
import { DEFAULT_AGENT_INFO, frontMatterDescription, listUserAgents, MIRROR_MARK } from '../../src/roster/agents';
import { proposeRemaps } from '../../src/roster/drift';
import { RosterEngine, type RosterHost, type RosterSidecar } from '../../src/roster/engine';
import { FakeFs, posixJoin } from '../../src/roster/fakePorts';
import { EMPTY_MAP, integratedAgents, parseMap, reposOf, serializeMap, setAgent } from '../../src/roster/map';

const NOW = '2026-10-13T10:00:00Z';
const BLANKET = { on: false, suppressed: [], noSwitch: [], unsupported: [] };

// ------------------------------------------------------------------ map

test('map: an entry must be a real object, repos must be a real object, and the lists come out sorted', () => {
  for (const bad of [null, 5, 'x', []]) {
    const r = parseMap(JSON.stringify({ version: 1, repos: { 'a/x': bad } }));
    assert.deepEqual(r.map.repos, {}, JSON.stringify(bad));
    assert.match(r.warning ?? '', /1 unusable entry \(a\/x\)/);
  }
  assert.match(parseMap('{"version":1,"repos":null}').warning ?? '', /unknown shape/);
  assert.match(parseMap('{"version":1,"repos":5}').warning ?? '', /unknown shape/);
  assert.match(parseMap('null').warning ?? '', /unknown shape/);
  let m = EMPTY_MAP;
  m = setAgent(m, 'a/z', 'zed', 'yours', 's', NOW);
  m = setAgent(m, 'a/y', 'amy', 'yours', 's', NOW);
  m = setAgent(m, 'a/x', 'zed', 'yours', 's', NOW);
  assert.deepEqual(integratedAgents(m), ['amy', 'zed']);
  assert.deepEqual(reposOf(m, 'zed'), ['a/x', 'a/z']);
  assert.deepEqual(Object.keys(JSON.parse(serializeMap(m)).repos), ['a/x', 'a/y', 'a/z']);
  // a write with the repo "a/y" first still lists them sorted
  const r = parseMap(JSON.stringify({ version: 1, repos: { 'a/x': { agent: 'p', source: 'default', signature: 's', mappedAt: 't' } } }));
  assert.equal(r.map.repos['a/x']!.source, 'default');
});

// ---------------------------------------------------------------- agents

test('agents: front-matter descriptions in every spelling, and only real agent files are listed, sorted', () => {
  assert.equal(frontMatterDescription('---\r\nname: x\r\ndescription: Windows line ends\r\n---\r\nbody'), 'Windows line ends');
  assert.equal(frontMatterDescription('---\ndescription:no space\n---'), 'no space');
  assert.equal(frontMatterDescription('---\ndescription:\ttab\n---'), 'tab');
  assert.equal(frontMatterDescription('---\nname: x\n  description: indented is not a key\n---'), '');
  assert.equal(frontMatterDescription('---\ndescription: a "quoted" word\n---'), 'a "quoted" word');
  assert.equal(frontMatterDescription('---\ndescription: "ends quoted"\n---'), 'ends quoted');
  assert.equal(frontMatterDescription("---\ndescription: 'single'\n---"), 'single');
  assert.equal(frontMatterDescription('text\n---\ndescription: not at the start\n---'), '');
  assert.deepEqual(REAL_DEFAULT_NAMES, ['dev'], 'only J.O.B.S Dev is a default now (the three stack defaults were dropped)');
  assert.deepEqual(DEFAULT_AGENT_INFO.map((d) => d.name), ['stack-a', 'stack-b', 'stack-c', 'dev'], 'the stand-in defaults of testDefaults.ts, before J.O.B.S Dev');
  for (const d of DEFAULT_AGENT_INFO) assert.ok(d.description.length > 10);
  const fs = new FakeFs();
  const d = '/h/a';
  fs.writeFile(`${d}/zed.agent.md`, 'z');
  fs.writeFile(`${d}/amy.agent.md`, 'a');
  fs.writeFile(`${d}/agent.md.txt`, 'no');
  fs.writeFile(`${d}/x.agent.mdx`, 'no');
  fs.writeFile(`${d}/jobs-user-q.agent.md`, `body ${MIRROR_MARK}`);
  fs.writeFile(`${d}/jobs-user-q2.md`, 'plain md, kept: only the mirror prefix with the mark is skipped');
  const list = listUserAgents(fs, d, posixJoin);
  assert.deepEqual(list.map((a) => a.name), ['amy', 'jobs-user-q2', 'zed']);
  assert.deepEqual(list.map((a) => a.file), ['amy.agent.md', 'jobs-user-q2.md', 'zed.agent.md']);
  const mdOnly = listUserAgents(Object.assign(new FakeFs(), { readFile: (f: string) => (f.endsWith('gone.agent.md') ? undefined : 'x') , readdir: () => ['gone.agent.md', 'here.agent.md', 'also.md'] }), d, posixJoin);
  assert.deepEqual(mdOnly.map((a) => a.name), ['also', 'here'], 'an unreadable file is skipped');
});

test('drift: the same default agent that already fits is not proposed even when the signature changed', () => {
  const m = setAgent(EMPTY_MAP, 'a/x', 'stack-b', 'default', 'terraform+aws', NOW);
  assert.deepEqual(proposeRemaps(m, [{ repo: 'a/x', exists: true, signature: 'cdk+aws', agent: 'stack-b' }]), []);
  assert.equal(proposeRemaps(m, [{ repo: 'a/x', exists: true, signature: 'cdk+aws', agent: null }]).length, 1);
});

// ---------------------------------------------------------------- engine

interface Rig {
  engine: RosterEngine;
  host: RosterHost;
  fs: FakeFs;
  calls: { method: string; params: Record<string, unknown> }[];
  infos: string[];
  warns: string[];
  saved: string[];
  integratedCalls: string[][];
}

function rig(opts: {
  repos?: { name: string; path: string | undefined }[];
  scanAnswer?: unknown;
  scaffold?: (p: Record<string, unknown>) => unknown;
  noIntegratedHook?: boolean;
} = {}): Rig {
  const fs = new FakeFs();
  const calls: Rig['calls'] = [];
  const infos: string[] = [];
  const warns: string[] = [];
  const saved: string[] = [];
  const integratedCalls: string[][] = [];
  const repos = opts.repos ?? [{ name: 'acme/svc', path: '/r/svc' }];
  const scan = opts.scanAnswer ?? { repos: [{ repo: 'acme/svc', exists: true, stack: { id: 'unhandled', signature: 'go', evidence: ['go.mod present'] }, probe: {} }], scan: { attributed: [], unhandled: [] } };
  const sidecar: RosterSidecar = {
    request: async <T,>(method: string, params: unknown) => {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === 'roster/scan') return scan as T;
      const p = params as Record<string, unknown>;
      if (opts.scaffold) return opts.scaffold(p) as T;
      const c = p.commands as { build?: string; test?: string } | undefined;
      const name = (p.name as string) ?? 'svc-agent';
      const stack = { id: 'unhandled', signature: 'go', evidence: ['go.mod present'] };
      if (!c?.build || !c?.test) return { name, stack, result: { status: 'needs-commands', missing: ['build', 'test'], suggestions: { build: 'go build ./...' } } } as T;
      const body = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
      return { name, stack, result: { status: 'ready', name, markdown: `---\nname: ${name}\ndescription: d\n---\n# ${name}\n${body}\n` } } as T;
    },
  };
  const host: RosterHost = {
    homeDir: () => '/h',
    now: () => NOW,
    repos: () => repos,
    readMap: () => undefined,
    writeMap: async (t) => void saved.push(t),
    fs,
    info: (m) => infos.push(m),
    warn: (m) => warns.push(m),
    blanket: () => BLANKET,
    ...(opts.noIntegratedHook ? {} : { onIntegratedChanged: (i: string[]) => void integratedCalls.push(i) }),
    log: () => undefined,
  };
  return { engine: new RosterEngine(host, sidecar), host, fs, calls, infos, warns, saved, integratedCalls };
}

test('engine: the scan sends exactly the repos that have a checkout, with name and path', async () => {
  const r = rig({ repos: [{ name: 'a/one', path: '/r/one' }, { name: 'a/none', path: undefined }, { name: 'a/empty', path: '' }] });
  await r.engine.scan();
  assert.deepEqual(r.calls[0]!.params, { repos: [{ name: 'a/one', path: '/r/one' }] });
  const rows = await r.engine.scan();
  assert.deepEqual(rows.map((x) => [x.repo, x.exists, x.signature, x.agent]), [['a/one', false, 'unknown', null], ['a/none', false, 'unknown', null], ['a/empty', false, 'unknown', null]], 'a repo the sidecar did not answer for is "unknown", not detected');
});

test('engine: a map saved without a hook is fine (the fallback save), and its entry carries the scanned signature', async () => {
  const r = rig({ noIntegratedHook: true });
  await r.engine.refresh();
  assert.equal(r.engine.map().repos['acme/svc']!.agent, 'dev');
  assert.equal(r.engine.map().repos['acme/svc']!.signature, 'go');
  assert.equal(r.saved.length, 1);
});

test('engine: accepting or keeping with nothing to do answers false and changes nothing', async () => {
  const r = rig();
  await r.engine.scan();
  assert.equal(await r.engine.acceptDrift('acme/svc'), false);
  assert.equal(await r.engine.keepAgent('acme/svc'), false);
  assert.equal(r.saved.length, 0);
});

test('engine: uniqueName counts up past taken names', () => {
  const r = rig();
  r.fs.writeFile('/h/.copilot/agents/x.agent.md', '1');
  r.fs.writeFile('/h/.copilot/agents/x-2.agent.md', '2');
  assert.equal(r.engine.uniqueName('x'), 'x-3');
  assert.equal(r.engine.uniqueName('fresh'), 'fresh');
  assert.equal(r.engine.uniqueName('jobs-x'), 'my-jobs-x');
  assert.equal(r.engine.uniqueName('stack-c'), 'stack-c-2');
});

test('engine: writeAgentFile - the file ends with exactly one newline, the front matter name follows the free name, and a file that appears at the last moment is never overwritten', () => {
  const r = rig();
  const w = r.engine.writeAgentFile('svc-agent', '---\nname: old-name\ndescription: d\n---\nno newline');
  assert.equal(r.fs.readFile(w.file), '---\nname: svc-agent\ndescription: d\n---\nno newline\n');
  const once = r.engine.writeAgentFile('other', '---\nname: other\n---\nends with one\n');
  assert.equal(r.fs.readFile(once.file), '---\nname: other\n---\nends with one\n', 'not doubled');
  const crlf = r.engine.writeAgentFile('win', '---\r\nname: x\r\n---\r\nbody\r\n');
  assert.match(r.fs.readFile(crlf.file) ?? '', /^---\r\nname: win\r\n---/, 'a Windows file keeps its line ends');
  assert.equal(r.engine.writeAgentFile('plain', 'no front matter').name, 'plain', 'text without front matter is still written under the free name');
  assert.equal(r.fs.readFile('/h/.copilot/agents/plain.agent.md'), '---\nname: plain\n---\nno front matter\n', 'M5a-fix item 9: text with no front matter gets a name: block');
  // the file appears between the free-name check and the write: nothing is written over it
  const race = rig();
  race.fs.writeFile('/h/.copilot/agents/late.agent.md', 'MINE');
  const real = race.fs.exists.bind(race.fs);
  let seen = 0;
  race.fs.exists = (p: string) => (p.endsWith('late.agent.md') ? (seen += 1) > 1 : real(p));
  assert.throws(() => race.engine.writeAgentFile('late', 'x'), /appeared while it was being written/);
  assert.equal(race.fs.readFile('/h/.copilot/agents/late.agent.md'), 'MINE');
});

