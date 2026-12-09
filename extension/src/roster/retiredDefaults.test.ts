// (2.5.1 M5a-fix: the production entry that runs this migration is roster/refresh.ts, tested in refresh.test.ts.)
// The stack defaults (nextjs-backend, aws-iac, react-native-ios) are gone. A repo still mapped to one of them (or attributed to one by the
// sidecar's stack scan) falls back to J.O.B.S Dev, and says so once: a trace line and a notice.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_AGENT_INFO } from './agents.js';
import { RosterEngine, type RosterHost, type RosterSidecar } from './engine.js';
import { FakeFs } from './fakePorts.js';
import { EMPTY_MAP, serializeMap, setAgent } from './map.js';

const NOW = '2026-11-19T10:00:00Z';
const RETIRED = ['nextjs-backend', 'aws-iac', 'react-native-ios'];

function rig(mapText: string | undefined, attributedTo: string | null = null) {
  const store = { value: mapText };
  const infos: string[] = [];
  const warns: string[] = [];
  const logs: string[] = [];
  const sidecar: RosterSidecar = {
    request: async <T,>() =>
      ({
        repos: [{ repo: 'acme/web', exists: true, stack: { id: attributedTo ?? 'unhandled', signature: 'node+next+npm', evidence: [] }, probe: {} }],
        scan: { attributed: attributedTo ? [{ agent: attributedTo, repos: ['acme/web'] }] : [], unhandled: [] },
      }) as T,
  };
  const host: RosterHost = {
    homeDir: () => '/h',
    now: () => NOW,
    repos: () => [{ name: 'acme/web', path: '/r/web' }],
    readMap: () => store.value,
    writeMap: async (t) => {
      store.value = t;
    },
    fs: new FakeFs(),
    info: (m) => infos.push(m),
    warn: (m) => warns.push(m),
    blanket: () => ({ on: false, mirrored: [], note: '' }) as never,
    log: (m) => logs.push(m),
  };
  return { host, sidecar, store, infos, warns, logs };
}

test('the three stack defaults are not in DEFAULT_AGENT_INFO', () => {
  assert.deepEqual(DEFAULT_AGENT_INFO.map((d) => d.name), ['dev']);
});

for (const name of RETIRED) {
  test(`a repo mapped to ${name} falls back to J.O.B.S Dev and says so once, in the trace and in a notice`, async () => {
    const r = rig(serializeMap(setAgent(EMPTY_MAP, 'acme/web', name, 'default', 'node+next+npm', NOW)));
    const e = new RosterEngine(r.host, r.sidecar);
    await e.refresh();
    assert.equal(e.map().repos['acme/web']!.agent, 'dev');
    assert.equal(e.map().repos['acme/web']!.fallback, true);
    assert.equal(r.infos.filter((m) => m.includes(name)).length, 1, 'one notice');
    assert.match(r.infos[0]!, /J\.O\.B\.S Dev/);
    assert.equal(r.logs.filter((m) => m.includes(name) && m.includes('J.O.B.S Dev')).length, 1, 'one trace line');
    await e.refresh();
    assert.equal(r.infos.filter((m) => m.includes(name)).length, 1, 'said once: a second refresh is silent');
    assert.equal(r.logs.filter((m) => m.includes(name)).length, 1);
  });
}

test('a repo the sidecar attributes to a retired stack default (and that has no map entry) is set to J.O.B.S Dev as the fallback', async () => {
  const r = rig(undefined, 'aws-iac');
  const e = new RosterEngine(r.host, r.sidecar);
  await e.refresh();
  assert.equal(e.map().repos['acme/web']!.agent, 'dev');
  assert.equal(e.map().repos['acme/web']!.fallback, true);
});

test('one of the person\'s own agents that happens to be called aws-iac is left alone', async () => {
  const r = rig(serializeMap(setAgent(EMPTY_MAP, 'acme/web', 'aws-iac', 'yours', 'terraform+aws', NOW)));
  const e = new RosterEngine(r.host, r.sidecar);
  await e.refresh();
  assert.equal(e.map().repos['acme/web']!.agent, 'aws-iac');
  assert.equal(r.infos.length, 0);
});
