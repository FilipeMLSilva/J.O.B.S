// The production entry that fills the roster map. M5a removed `refresh()`'s only caller, so the map stayed empty and a repo mapped to a retired
// stack default was never migrated. These tests drive the two callers' shared entry (roster/refresh.ts: the sidecar becoming ready, and the Agents screen
// opening) with the real engine, not `engine.refresh()` directly.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RosterEngine, type RosterHost, type RosterSidecar } from './engine.js';
import { FakeFs } from './fakePorts.js';
import { EMPTY_MAP, parseMap, serializeMap, setAgent } from './map.js';
import { wireRosterRefresh } from './refresh.js';

const NOW = '2026-11-23T10:00:00Z';

function rig(mapText: string | undefined, opts: { sidecarFails?: boolean } = {}) {
  const store = { value: mapText };
  const infos: string[] = [];
  const logs: string[] = [];
  let listener: ((state: string) => void) | undefined;
  const sidecar: RosterSidecar & { onStateChanged(l: (state: string) => void): void; emit(state: string): void } = {
    request: async <T,>() => {
      if (opts.sidecarFails) throw new Error('sidecar is not up');
      return {
        repos: [
          { repo: 'acme/web', exists: true, stack: { id: 'unhandled', signature: 'node+next+npm', evidence: [] }, probe: {} },
          { repo: 'acme/svc', exists: true, stack: { id: 'unhandled', signature: 'kotlin+gradle', evidence: [] }, probe: {} },
        ],
        scan: { attributed: [], unhandled: [] },
      } as T;
    },
    onStateChanged: (l) => {
      listener = l;
    },
    emit: (state) => listener?.(state),
  };
  let written: () => void = () => undefined;
  const wrote = new Promise<void>((resolve) => {
    written = resolve;
  });
  const host: RosterHost = {
    homeDir: () => '/h',
    now: () => NOW,
    repos: () => [{ name: 'acme/web', path: '/r/web' }, { name: 'acme/svc', path: '/r/svc' }],
    readMap: () => store.value,
    writeMap: async (t) => {
      store.value = t;
      written();
    },
    fs: new FakeFs(),
    info: (m) => infos.push(m),
    warn: () => undefined,
    blanket: () => ({ on: false, suppressed: [], noSwitch: [], unsupported: [] }),
    log: () => undefined,
  };
  return { engine: new RosterEngine(host, sidecar), sidecar, store, infos, logs, wrote };
}

test('the sidecar becoming ready fills the map: a repo with no compatible agent gets J.O.B.S Dev as the fallback (the yellow dot)', async () => {
  const r = rig(undefined);
  wireRosterRefresh(r.sidecar, r.engine, (l) => r.logs.push(l));
  assert.deepEqual(r.engine.map().repos, {}, 'nothing before the sidecar is ready');
  r.sidecar.emit('starting');
  r.sidecar.emit('ready');
  await r.wrote;
  assert.deepEqual(Object.keys(r.engine.map().repos).sort(), ['acme/svc', 'acme/web']);
  assert.deepEqual([r.engine.map().repos['acme/svc']!.agent, r.engine.map().repos['acme/svc']!.fallback], ['dev', true]);
  assert.equal(parseMap(r.store.value).map.repos['acme/web']!.fallback, true, 'saved to the map file');
});

test('through the entry, a repo mapped to a retired stack default is migrated to J.O.B.S Dev and said once; the person\'s own agent of that name is left alone', async () => {
  for (const name of ['nextjs-backend', 'aws-iac', 'react-native-ios']) {
    const r = rig(serializeMap(setAgent(EMPTY_MAP, 'acme/web', name, 'default', 'node+next+npm', NOW)));
    const refresh = wireRosterRefresh(r.sidecar, r.engine, (l) => r.logs.push(l));
    r.sidecar.emit('ready');
    await r.wrote;
    await new Promise((resolve) => setImmediate(resolve)); // the notice follows the save: let the engine finish
    assert.equal(r.engine.map().repos['acme/web']!.agent, 'dev', name);
    assert.equal(r.engine.map().repos['acme/web']!.fallback, true, name);
    assert.equal(r.infos.filter((m) => m.includes(name)).length, 1, 'one notice');
    await refresh(); // the screen opening later: nothing more to say
    assert.equal(r.infos.filter((m) => m.includes(name)).length, 1, 'said once');
  }
  const own = rig(serializeMap(setAgent(EMPTY_MAP, 'acme/web', 'aws-iac', 'yours', 'terraform+aws', NOW)));
  wireRosterRefresh(own.sidecar, own.engine, (l) => own.logs.push(l));
  own.sidecar.emit('ready');
  await own.wrote;
  assert.equal(own.engine.map().repos['acme/web']!.agent, 'aws-iac');
  assert.equal(own.infos.length, 0);
});

test('only the first ready refreshes; the returned refresh (the Agents screen opening) runs it again, and re-reads the map so a pick the screen wrote is never put back', async () => {
  const r = rig(undefined);
  const refresh = wireRosterRefresh(r.sidecar, r.engine, (l) => r.logs.push(l));
  r.sidecar.emit('ready');
  await r.wrote;
  // the screen writes a pick into the map file itself (agentsPanel.ts); the engine's copy is now older
  r.store.value = serializeMap(setAgent(parseMap(r.store.value).map, 'acme/svc', 'mine', 'yours', 'kotlin+gradle', NOW));
  r.sidecar.emit('ready'); // a restart of the sidecar: not a second refresh
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(parseMap(r.store.value).map.repos['acme/svc']!.agent, 'mine');
  await refresh();
  assert.equal(r.engine.map().repos['acme/svc']!.agent, 'mine', 'the screen opening re-reads the file: the pick stands');
  assert.equal(parseMap(r.store.value).map.repos['acme/svc']!.agent, 'mine');
});

test('a refresh that fails is one trace line and never throws, at activation or from the screen', async () => {
  const r = rig(undefined, { sidecarFails: true });
  const refresh = wireRosterRefresh(r.sidecar, r.engine, (l) => r.logs.push(l));
  r.sidecar.emit('ready');
  await new Promise((resolve) => setImmediate(resolve));
  await refresh();
  assert.equal(r.logs.length, 2);
  assert.match(r.logs[0]!, /the roster refresh failed: sidecar is not up/);
  assert.deepEqual(r.engine.map().repos, {});
});

test('F3 #4: a pick the Agents screen writes WHILE the scan runs survives the refresh save (the map is read again after the scan)', async () => {
  const r = rig(undefined);
  const request = r.sidecar.request.bind(r.sidecar);
  r.sidecar.request = (async (...a: Parameters<typeof request>) => {
    const answer = await request(...a);
    // the screen writes its pick straight to the map file while the sidecar is still answering
    r.store.value = serializeMap(setAgent(parseMap(r.store.value).map, 'acme/web', 'mine', 'yours', 'node+next+npm', NOW));
    return answer;
  }) as typeof r.sidecar.request;
  wireRosterRefresh(r.sidecar, r.engine, (l) => r.logs.push(l));
  r.sidecar.emit('ready');
  await r.wrote;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(parseMap(r.store.value).map.repos['acme/web']!.agent, 'mine', 'the pick is not put back');
  assert.equal(parseMap(r.store.value).map.repos['acme/svc']!.fallback, true, 'the fallback for the other repo is still written');
});
