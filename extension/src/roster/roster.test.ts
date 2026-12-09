// The map, the user's agents, drift and the engine (the scan, the J.O.B.S Dev fallback, repo facts, the agent-file write, drift proposals).
// The old page's view and dropdown tests went with it (the Agents screen is tested in wizard/agentsScreen.test.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import './testDefaults.js';
import { agentStem, frontMatterDescription, listUserAgents, MIRROR_MARK } from './agents.js';
import { proposeRemaps, acceptProposal, keepAgent } from './drift.js';
import { RosterEngine, type RosterHost, type RosterSidecar } from './engine.js';
import { FakeFs, posixJoin } from './fakePorts.js';
import { clearRepo, EMPTY_MAP, integratedAgents, parseMap, reposOf, serializeMap, setAgent } from './map.js';

const NOW = '2026-10-13T10:00:00Z';

// ------------------------------------------------------------------------ map

test('map: serialise and parse round-trip, sorted', () => {
  let m = setAgent(EMPTY_MAP, 'acme/b', 'mine', 'yours', 'python', NOW);
  m = setAgent(m, 'acme/a', 'stack-b', 'default', 'terraform+aws', NOW);
  const text = serializeMap(m);
  assert.ok(text.indexOf('acme/a') < text.indexOf('acme/b'));
  assert.deepEqual(parseMap(text).map, m);
  assert.equal(parseMap(text).warning, undefined);
});

test('map: missing text is an empty map without a warning; broken text is an empty map WITH one', () => {
  assert.deepEqual(parseMap(undefined), { map: { version: 1, repos: {} } });
  assert.deepEqual(parseMap('  \n'), { map: { version: 1, repos: {} } });
  for (const bad of ['{ nope', '[]', '{"version":2,"repos":{}}', '{"version":1}', '{"version":1,"repos":[]}', 'null']) {
    const r = parseMap(bad);
    assert.deepEqual(r.map.repos, {}, bad);
    assert.match(r.warning ?? '', /ignored/, bad);
  }
});

test('map: unusable entries are dropped and named, good ones kept', () => {
  const r = parseMap(JSON.stringify({ version: 1, repos: { 'a/ok': { agent: 'x', source: 'yours', signature: 's', mappedAt: 't' }, 'a/bad': { agent: '', source: 'yours', signature: 's', mappedAt: 't' }, 'a/bad2': { agent: 'x', source: 'other', signature: 's', mappedAt: 't' }, 'a/bad3': 5 } }));
  assert.deepEqual(Object.keys(r.map.repos), ['a/ok']);
  assert.match(r.warning ?? '', /3 unusable entries \(a\/bad, a\/bad2, a\/bad3\); they were dropped/);
  const one = parseMap(JSON.stringify({ version: 1, repos: { 'a/bad': {} } }));
  assert.match(one.warning ?? '', /1 unusable entry \(a\/bad\); it was dropped/);
});

test('map: set, clear and integrated agents never change the old map', () => {
  const m0 = EMPTY_MAP;
  const m1 = setAgent(m0, 'a/x', 'mine', 'yours', 's', NOW);
  const m2 = setAgent(m1, 'a/y', 'mine', 'yours', 's', NOW);
  const m3 = setAgent(m2, 'a/z', 'stack-b', 'default', 's', NOW);
  assert.deepEqual(m0.repos, {});
  assert.deepEqual(integratedAgents(m3), ['mine'], 'one name, defaults are not integrated');
  assert.deepEqual(reposOf(m3, 'mine'), ['a/x', 'a/y']);
  assert.deepEqual(Object.keys(clearRepo(m3, 'a/x').repos).sort(), ['a/y', 'a/z']);
  assert.equal(Object.keys(m3.repos).length, 3);
});

// --------------------------------------------------------------------- agents

test('agents: the person\'s own agents are listed, J.O.B.S\'s own and its mirrors are not', () => {
  const fs = new FakeFs();
  const d = '/h/.copilot/agents';
  fs.writeFile(`${d}/jobs-dev.agent.md`, '---\nname: dev\n---');
  fs.writeFile(`${d}/jobs-po.agent.md`, 'po');
  fs.writeFile(`${d}/jobs-user-x.agent.md`, `body\n${MIRROR_MARK}\n`);
  fs.writeFile(`${d}/jobs-user-notes.agent.md`, 'no mark: this one is the person\'s');
  fs.writeFile(`${d}/zeta.agent.md`, '---\nname: zeta\ndescription: "Z agent"\n---\nbody');
  fs.writeFile(`${d}/alpha.md`, '---\ndescription: A agent\n---');
  fs.writeFile(`${d}/notes.txt`, 'not an agent');
  const list = listUserAgents(fs, d, posixJoin);
  assert.deepEqual(list.map((a) => a.name), ['alpha', 'jobs-user-notes', 'zeta']);
  assert.equal(list.find((a) => a.name === 'zeta')!.description, 'Z agent');
  assert.equal(list.find((a) => a.name === 'alpha')!.description, 'A agent');
  assert.deepEqual(listUserAgents(fs, '/nowhere', posixJoin), []);
});

test('agents: stems and descriptions', () => {
  assert.equal(agentStem('a.agent.md'), 'a');
  assert.equal(agentStem('a.md'), 'a');
  assert.equal(agentStem('a.txt'), 'a.txt');
  assert.equal(frontMatterDescription('no front matter'), '');
  assert.equal(frontMatterDescription('---\nname: x\n---\ndescription: in the body'), '');
  assert.equal(frontMatterDescription("---\ndescription: 'quoted one'\n---"), 'quoted one');
});

// ---------------------------------------------------------------------- drift

const cur = (repo: string, signature: string, agent: string | null, exists = true) => ({ repo, signature, agent, exists });

test('drift: a changed signature is proposed, never applied', () => {
  const m = setAgent(EMPTY_MAP, 'a/infra', 'stack-a', 'default', 'node+next+npm', NOW);
  const p = proposeRemaps(m, [cur('a/infra', 'terraform+aws', 'stack-b')]);
  assert.equal(p.length, 1);
  assert.deepEqual([p[0]!.fromAgent, p[0]!.toAgent, p[0]!.oldSignature, p[0]!.newSignature], ['stack-a', 'stack-b', 'node+next+npm', 'terraform+aws']);
  assert.match(p[0]!.reason, /Re-map it to stack-b\?/);
  assert.equal(m.repos['a/infra']!.agent, 'stack-a', 'the map did not change');
});

test('drift: nothing is proposed for the same signature, an unmapped repo, a missing checkout, or an agent that still fits', () => {
  const m = setAgent(setAgent(EMPTY_MAP, 'a/x', 'mine', 'yours', 'python', NOW), 'a/web', 'stack-a', 'default', 'node+next+npm', NOW);
  assert.deepEqual(proposeRemaps(m, [cur('a/x', 'python', null)]), []);
  assert.deepEqual(proposeRemaps(m, [cur('a/unmapped', 'go', null)]), []);
  assert.deepEqual(proposeRemaps(m, [cur('a/x', 'unknown', null, false)]), []);
  assert.deepEqual(proposeRemaps(m, [cur('a/web', 'node+express+npm', 'stack-a')]), [], 'same default agent still handles the new stack');
});

test('drift: an unhandled new stack proposes a new definition; the person\'s own agent can be kept or the proposal accepted', () => {
  const m = setAgent(EMPTY_MAP, 'a/x', 'mine', 'yours', 'python', NOW);
  const p = proposeRemaps(m, [cur('a/x', 'kotlin+gradle', null)])[0]!;
  assert.equal(p.toAgent, null);
  assert.match(p.reason, /Add a new definition/);
  assert.equal(acceptProposal(m, p, NOW), m, 'there is nothing to re-map to');
  const kept = keepAgent(m, p, '2026-10-14T00:00:00Z');
  assert.equal(kept.repos['a/x']!.agent, 'mine');
  assert.equal(kept.repos['a/x']!.signature, 'kotlin+gradle');
  assert.deepEqual(proposeRemaps(kept, [cur('a/x', 'kotlin+gradle', null)]), [], 'not proposed again');
  const q = proposeRemaps(setAgent(EMPTY_MAP, 'a/i', 'stack-a', 'default', 'node+next+npm', NOW), [cur('a/i', 'terraform+aws', 'stack-b')])[0]!;
  const accepted = acceptProposal(EMPTY_MAP, q, NOW);
  assert.deepEqual([accepted.repos['a/i']!.agent, accepted.repos['a/i']!.source, accepted.repos['a/i']!.signature], ['stack-b', 'default', 'terraform+aws']);
  assert.equal(keepAgent(EMPTY_MAP, q, NOW), EMPTY_MAP, 'nothing to keep for an unmapped repo');
});

test('drift: proposals come out sorted by repo', () => {
  let m = setAgent(EMPTY_MAP, 'a/z', 'x', 'yours', 's1', NOW);
  m = setAgent(m, 'a/b', 'x', 'yours', 's1', NOW);
  assert.deepEqual(proposeRemaps(m, [cur('a/z', 's2', null), cur('a/b', 's2', null)]).map((p) => p.repo), ['a/b', 'a/z']);
});

const blanket = { on: true, suppressed: ['agents'], noSwitch: [], unsupported: [] };

// --------------------------------------------------------------------- engine

interface Rig {
  host: RosterHost;
  sidecar: RosterSidecar;
  fs: FakeFs;
  calls: { method: string; params: Record<string, unknown> }[];
  infos: string[];
  warns: string[];
  mapText: { value: string | undefined };
  integratedChanges: string[][];
}

function rig(opts: { repos?: { name: string; path: string | undefined }[]; scan?: unknown; scaffold?: (p: Record<string, unknown>) => unknown } = {}): Rig {
  const fs = new FakeFs();
  const calls: Rig['calls'] = [];
  const mapText: Rig['mapText'] = { value: undefined };
  const integratedChanges: string[][] = [];
  const infos: string[] = [];
  const warns: string[] = [];
  const repos = opts.repos ?? [{ name: 'acme/svc', path: '/r/svc' }];
  const sidecar: RosterSidecar = {
    request: async <T,>(method: string, params: unknown) => {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === 'roster/scan') return (opts.scan ?? { repos: [{ repo: 'acme/svc', exists: true, stack: { id: 'unhandled', signature: 'kotlin+gradle', evidence: ['build.gradle.kts present'] }, probe: {} }], scan: { attributed: [], unhandled: [] } }) as T;
      if (method === 'roster/scaffold') return (opts.scaffold ? opts.scaffold(params as Record<string, unknown>) : defaultScaffold(params as Record<string, unknown>)) as T;
      throw new Error(`unexpected ${method}`);
    },
  };
  const host: RosterHost = {
    homeDir: () => '/h',
    now: () => NOW,
    repos: () => repos,
    readMap: () => mapText.value,
    writeMap: async (t) => {
      mapText.value = t;
    },
    fs,
    info: (m) => infos.push(m),
    warn: (m) => warns.push(m),
    blanket: () => blanket,
    onIntegratedChanged: (i) => {
      integratedChanges.push(i);
    },
    log: () => undefined,
  };
  return { host, sidecar, fs, calls, infos, warns, mapText, integratedChanges };
}

function defaultScaffold(p: Record<string, unknown>): unknown {
  const commands = p.commands as { build?: string; test?: string } | undefined;
  const name = (p.name as string | undefined) ?? 'svc-agent';
  const stack = { id: 'unhandled', signature: 'kotlin+gradle', evidence: ['build.gradle.kts present'] };
  if (!commands?.build || !commands?.test) return { name, stack, result: { status: 'needs-commands', missing: ['build', 'test'], suggestions: { test: 'gradle test' } } };
  return { name, stack, result: { status: 'ready', name, markdown: `---\nname: ${name}\ndescription: d\n---\n# ${name}\n- Build: \`${commands.build}\`\n- Test: \`${commands.test}\`\n` } };
}

test('engine: unmap clears a repo, and a save that changes the integrated agents tells the blanket', async () => {
  const r = rig();
  r.mapText.value = serializeMap(setAgent(EMPTY_MAP, 'acme/svc', 'mine', 'yours', 'kotlin+gradle', NOW));
  const e = new RosterEngine(r.host, r.sidecar);
  assert.deepEqual(e.integrated(), ['mine']);
  await e.unmap('acme/svc');
  assert.deepEqual(e.map().repos, {});
  assert.deepEqual(r.integratedChanges, [[]], 'moving off an agent un-integrates it');
});

test('engine: a broken saved map is not a crash, and nothing is written over it, not even the J.O.B.S Dev fallback', async () => {
  const r = rig();
  r.mapText.value = '{ broken';
  const e = new RosterEngine(r.host, r.sidecar);
  await e.refresh();
  assert.deepEqual(e.map().repos, {});
  assert.equal(r.mapText.value, '{ broken', 'the file is exactly what it was');
});

test('engine: a repo with no checkout is listed as not detectable and is not sent to the scan', async () => {
  const r = rig({ repos: [{ name: 'acme/gone', path: undefined }] });
  const e = new RosterEngine(r.host, r.sidecar);
  const rows = await e.scan();
  assert.equal(r.calls.length, 0);
  assert.equal(rows[0]!.exists, false);
  assert.deepEqual(e.map().repos, {}, 'its stack is not known: no fallback is set');
  assert.match(await e.repoFacts('acme/gone'), /no checkout on this machine/);
});

test('engine: repoFacts is the deterministic floor: the stack, its evidence and the commands (or what is missing), from one probe call and no model', async () => {
  const r = rig();
  const e = new RosterEngine(r.host, r.sidecar);
  const text = await e.repoFacts('acme/svc');
  assert.match(text, /Stack signature: kotlin\+gradle/);
  assert.match(text, /- build\.gradle\.kts present/);
  assert.match(text, /did not detect the build and test command/);
  assert.match(text, /never guesses one/);
  assert.deepEqual(r.calls.map((c) => c.method), ['roster/scaffold']);
  assert.deepEqual(r.calls[0]!.params, { repos: [{ name: 'acme/svc', path: '/r/svc' }] }, 'one repo, no name, no commands: it only probes');
  const ready = rig({ scaffold: () => ({ name: 'svc-agent', stack: { id: 'unhandled', signature: 'go', evidence: ['go.mod present'] }, result: { status: 'ready', name: 'svc-agent', markdown: '---\nname: svc-agent\n---\n- Test: `go test ./...`\n' } }) });
  assert.match(await new RosterEngine(ready.host, ready.sidecar).repoFacts('acme/svc'), /- Test: `go test \.\/\.\.\.`/);
  assert.match(await e.repoFacts('acme/ghost'), /no repo called acme\/ghost/);
  const gone = rig({ repos: [{ name: 'acme/gone', path: undefined }] });
  assert.match(await new RosterEngine(gone.host, gone.sidecar).repoFacts('acme/gone'), /no checkout on this machine/);
  assert.equal(gone.calls.length, 0, 'a repo with no checkout is not probed');
});

test('engine: writeAgentFile writes to ~/.copilot/agents under a free name and never overwrites: a taken name, a default name or jobs- gets a different one', () => {
  const r = rig();
  r.fs.writeFile('/h/.copilot/agents/svc-agent.agent.md', 'MINE, keep');
  const e = new RosterEngine(r.host, r.sidecar);
  const md = '---\nname: svc-agent\ndescription: d\n---\n# svc-agent\n';
  const w = e.writeAgentFile('svc-agent', md);
  assert.deepEqual([w.name, w.requested, w.file.replaceAll('\\', '/')], ['svc-agent-2', 'svc-agent', '/h/.copilot/agents/svc-agent-2.agent.md']);
  assert.equal(r.fs.readFile('/h/.copilot/agents/svc-agent.agent.md'), 'MINE, keep', 'nothing is overwritten');
  assert.match(r.fs.readFile(w.file) ?? '', /^---\nname: svc-agent-2\n/, 'the front matter follows the free name');
  assert.equal(e.writeAgentFile('stack-b', md).name, 'stack-b-2');
  assert.equal(e.writeAgentFile('jobs-thing', md).name, 'my-jobs-thing');
  assert.equal(e.writeAgentFile('My Agent!', md).name, 'my-agent');
  assert.throws(() => e.writeAgentFile('  ', md), /needs a name/);
  assert.throws(() => e.writeAgentFile('x', '   '), /empty/);
  assert.equal(e.uniqueName('jobs-thing'), 'my-jobs-thing-2', 'the one just written is taken now');
});

test('engine: drift is proposed in the view and the map changes only when the person accepts', async () => {
  const r = rig({ scan: { repos: [{ repo: 'acme/svc', exists: true, stack: { id: 'stack-b', signature: 'terraform+aws', evidence: [] }, probe: {} }], scan: { attributed: [{ agent: 'stack-b', repos: ['acme/svc'] }], unhandled: [] } } });
  r.mapText.value = serializeMap(setAgent(EMPTY_MAP, 'acme/svc', 'stack-a', 'default', 'node+next+npm', NOW));
  const e = new RosterEngine(r.host, r.sidecar);
  await e.refresh();
  assert.equal(e.drift()[0]?.toAgent, 'stack-b');
  assert.equal(e.map().repos['acme/svc']!.agent, 'stack-a', 'scanning does not re-map');
  await e.refresh();
  assert.equal(e.map().repos['acme/svc']!.agent, 'stack-a', 'neither does scanning again');
  assert.equal(r.mapText.value.includes('stack-b'), false, 'nothing was saved');
  assert.equal(await e.acceptDrift('acme/svc'), true);
  assert.equal(e.map().repos['acme/svc']!.agent, 'stack-b');
  assert.equal(await e.acceptDrift('acme/svc'), false, 'nothing left to accept');
  assert.equal(await e.keepAgent('acme/nobody'), false);
});

test('engine: keep my agent records the new signature and stops proposing', async () => {
  const r = rig({ scan: { repos: [{ repo: 'acme/svc', exists: true, stack: { id: 'stack-b', signature: 'terraform+aws', evidence: [] }, probe: {} }], scan: { attributed: [{ agent: 'stack-b', repos: ['acme/svc'] }], unhandled: [] } } });
  r.mapText.value = serializeMap(setAgent(EMPTY_MAP, 'acme/svc', 'stack-a', 'default', 'node+next+npm', NOW));
  const e = new RosterEngine(r.host, r.sidecar);
  await e.refresh();
  assert.equal(await e.keepAgent('acme/svc'), true);
  assert.equal(e.map().repos['acme/svc']!.agent, 'stack-a');
  assert.equal(e.drift().length, 0);
});

// ---------------------------------------------------------------- J.O.B.S Dev, the fallback

const stackOf = (repo: string, id: string, signature: string, exists = true) => ({ repo, exists, stack: { id, signature, evidence: [] }, probe: {} });

test('A repo whose stack no agent is compatible with gets J.O.B.S Dev after the scan, marked as the fallback; a chosen one, a compatible one and a missing checkout are left alone', async () => {
  const scan = {
    repos: [stackOf('acme/svc', 'unhandled', 'kotlin+gradle'), stackOf('acme/mine', 'unhandled', 'python'), stackOf('acme/web', 'stack-a', 'node+next+npm'), stackOf('acme/gone', 'unhandled', 'unknown', false)],
    scan: { attributed: [{ agent: 'stack-a', repos: ['acme/web'] }], unhandled: [] },
  };
  const repos = ['acme/svc', 'acme/mine', 'acme/web', 'acme/gone'].map((name) => ({ name, path: `/r/${name}` }));
  const r = rig({ repos, scan });
  r.mapText.value = serializeMap(setAgent(EMPTY_MAP, 'acme/mine', 'mine', 'yours', 'python', NOW));
  const e = new RosterEngine(r.host, r.sidecar);
  await e.refresh();
  assert.deepEqual(e.map().repos['acme/svc'], { agent: 'dev', source: 'default', signature: 'kotlin+gradle', mappedAt: NOW, fallback: true });
  assert.equal(e.map().repos['acme/mine']!.agent, 'mine', 'the person\'s pick stands');
  assert.equal(e.map().repos['acme/web'], undefined, 'a compatible agent is suggested, not set');
  assert.equal(e.map().repos['acme/gone'], undefined, 'a missing checkout: its stack is not known');
  assert.deepEqual(parseMap(r.mapText.value).map.repos['acme/svc']!.fallback, true, 'saved, and read back with its mark');
  assert.equal(r.integratedChanges.length, 0, 'J.O.B.S Dev is J.O.B.S\'s own: nothing to integrate');
});

test('A pick (written to the map file by the Agents screen) is not put back to the fallback by a later refresh; a default name is never free for a new agent', async () => {
  const r = rig();
  const e = new RosterEngine(r.host, r.sidecar);
  await e.refresh();
  assert.equal(e.map().repos['acme/svc']!.fallback, true);
  r.mapText.value = serializeMap(setAgent(EMPTY_MAP, 'acme/svc', 'stack-b', 'default', 'kotlin+gradle', NOW));
  await e.refresh();
  assert.deepEqual([e.map().repos['acme/svc']!.agent, e.map().repos['acme/svc']!.fallback], ['stack-b', undefined], 'the refresh reads the pick and does not set the fallback over it');
  assert.equal(e.uniqueName('dev'), 'dev-2', 'a new definition cannot take its name');
});

test('Drift with J.O.B.S Dev: a fallback whose stack gains a compatible agent is proposed that agent; a stack that loses its agent is proposed J.O.B.S Dev; never re-mapped by itself', async () => {
  const repos = [{ name: 'acme/svc', path: '/r/svc' }];
  const before = rig({ repos });
  await new RosterEngine(before.host, before.sidecar).refresh();
  const now = rig({ repos, scan: { repos: [stackOf('acme/svc', 'stack-a', 'node+next+npm')], scan: { attributed: [{ agent: 'stack-a', repos: ['acme/svc'] }], unhandled: [] } } });
  now.mapText.value = before.mapText.value;
  const e = new RosterEngine(now.host, now.sidecar);
  await e.refresh();
  assert.equal(e.map().repos['acme/svc']!.agent, 'dev', 'not re-mapped by itself');
  assert.match(e.drift()[0]?.reason ?? '', /which stack-a handles\. Re-map it to stack-a\?/);
  const lost = rig({ repos });
  lost.mapText.value = serializeMap(setAgent(EMPTY_MAP, 'acme/svc', 'stack-a', 'default', 'node+next+npm', NOW));
  const e2 = new RosterEngine(lost.host, lost.sidecar);
  await e2.refresh();
  assert.match(e2.drift()[0]?.reason ?? '', /which J\.O\.B\.S Dev handles\. Re-map it to J\.O\.B\.S Dev\?/);
  assert.equal(await e2.acceptDrift('acme/svc').then(() => e2.map().repos['acme/svc']!.agent), 'dev');
  const same = rig({ repos, scan: { repos: [stackOf('acme/svc', 'unhandled', 'kotlin+maven')], scan: { attributed: [], unhandled: [] } } });
  same.mapText.value = before.mapText.value;
  const sameEngine = new RosterEngine(same.host, same.sidecar);
  await sameEngine.refresh();
  assert.equal(sameEngine.drift()[0], undefined, 'still no compatible agent: J.O.B.S Dev still fits, nothing proposed');
});
