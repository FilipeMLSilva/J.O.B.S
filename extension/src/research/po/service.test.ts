// finish: the research service as the panel and the actions use it, over stand-in sources: the plan said in words, Confluence access read for real (no token =
// "Set Confluence token", the run goes on), the run kept across a reload (a new service finds the findings, a changed text makes them stale, a run cut by a close says so),
// the overrule / skip decisions kept across a reload, Run again. Synthetic data only.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { FakeConfluence } from '../../confluence/fakeConfluence.js';
import { confluenceTokenPresent } from '../../confluence/credentials.js';
import type { CommandRunner } from '../../wizard/ports.js';
import type { ResearchBlock, ResearchSource } from '../sources.js';
import { FileRunStore, JsonFile } from './fileStore.js';
import { MemoryRunStore, textHash, type RunDeps, type RunRecord, type RunStore } from './run.js';
import { PoResearchService, RESEARCH_CANCELLED, type Decisions, type DecisionStore, type ResearchServiceDeps } from './service.js';
import { emptyReport, type ResearchEnv } from './sourceKit.js';
import { PLACES, type PlaceId, type PoTicketText } from './types.js';

const never: CommandRunner = { run: async () => ({ code: 1, stdout: '', stderr: 'no process in this test' }) };
const TEXT: PoTicketText = { key: 'SHOP-47', project: 'SHOP', title: 'Refund gift card returns', what: 'Refund returned orders to the gift card.', why: 'Customers ask.', accs: ['The page is fast.'], edgeCases: [], intentConfirmed: true, classificationSet: true };
const REPO = [{ name: 'acme/shop-web' }];

const tmp: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'jobs-svc-'));
  tmp.push(d);
  return d;
};
after(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

const blockFor = (place: PlaceId): ResearchBlock => ({ source: place === 'jira-related' ? 'jira-related' : place === 'confluence' ? 'confluence' : place === 'repo-docs' ? 'repo-docs' : place === 'codebase' ? 'codebase' : 'code-history', title: `T ${place}`, text: `text of ${place}`, ref: `ref-${place}`, flags: [] });

function stubs(calls: PlaceId[] = [], only?: PlaceId[]): NonNullable<RunDeps['sourceFor']> {
  return (place: PlaceId, env: ResearchEnv): ResearchSource | undefined => {
    if (only && !only.includes(place)) return undefined; // the real source
    return {
      id: place,
      async gather() {
        calls.push(place);
        const r = (env.reports[place] = emptyReport());
        r.oneLine = `${place} found 1`;
        r.citation = `ref-${place}`;
        return [blockFor(place)];
      },
    };
  };
}

interface Rig {
  svc: PoResearchService;
  calls: PlaceId[];
  changes: number;
  text: { current: PoTicketText };
  access: { token: boolean; refreshed: number };
  asked: string[];
}

function rig(o: { store?: RunStore; decisions?: DecisionStore; known?: ResearchServiceDeps['known']; syncDefault?: boolean; model?: string; hold?: Promise<void>; onlyStubs?: PlaceId[]; ask?: ResearchServiceDeps['ask']; pickRepos?: ResearchServiceDeps['pickRepos']; memory?: ResearchServiceDeps['memory'] } = {}): Rig {
  const calls: PlaceId[] = [];
  const r: Rig = { svc: undefined as never, calls, changes: 0, text: { current: TEXT }, access: { token: true, refreshed: 0 }, asked: [] };
  r.svc = new PoResearchService({
    textOf: async () => r.text.current,
    known: o.known ?? (() => REPO),
    ask: o.ask ?? (async (q, options) => (r.asked.push(q), options[0])),
    ...(o.pickRepos ? { pickRepos: o.pickRepos } : {}),
    ...(o.memory ? { memory: o.memory } : {}),
    confirm: async (q) => (r.asked.push(q), false),
    ...(o.syncDefault !== undefined ? { syncDefault: () => o.syncDefault! } : {}),
    refreshAccess: async () => void r.access.refreshed++,
    base: () => ({
      runner: never,
      model: { ask: async () => (await o.hold, o.model ?? '{"findings":[]}') },
      confluence: { reader: new FakeConfluence({ pages: [] }), spaces: ['SHOP'], hasToken: () => r.access.token },
      sourceFor: stubs(calls, o.onlyStubs ?? PLACES.filter((p) => p !== 'confluence')),
      placeTimeoutMs: 2000,
    }),
    store: o.store ?? new MemoryRunStore(),
    ...(o.decisions ? { decisions: o.decisions } : {}),
    changed: () => void r.changes++,
    now: () => 1_000,
  });
  return r;
}

/** Waits for the run's own promise (it resolves after the temporary checkout is removed and the record is saved). */
const finished = async (r: Rig, key = 'SHOP-47'): Promise<void> => {
  for (let i = 0; i < 200 && !r.svc.runner.get(key); i++) await new Promise((res) => setTimeout(res, 5));
  await r.svc.runner.get(key)!.start();
};

describe('starting research says what it will do, in words', () => {
  it('names the places, the model request count, that Jira is not written, and that the PO can leave', async () => {
    const r = rig();
    const out = await r.svc.start('SHOP-47');
    assert.equal(out.started, true);
    assert.match(out.message, /Researching SHOP-47 in 5 places\. It uses 1 model request \(2 at most\) and writes nothing to Jira\. You can leave: it keeps working\./);
    await finished(r);
    assert.ok(r.changes > 0, 'the panel is told to draw again');
  });

  it('a second start while it runs does not start a second run (one agent per ticket)', async () => {
    let release: () => void = () => undefined;
    const r = rig({ hold: new Promise<void>((res) => (release = res)) });
    await r.svc.start('SHOP-47');
    const again = await r.svc.start('SHOP-47');
    assert.equal(again.started, false);
    assert.match(again.message, /already being researched/);
    release();
    await finished(r);
  });

  it('no repository set up: nothing starts and the reason says where to add one', async () => {
    const r = rig({ known: () => [] });
    const out = await r.svc.start('SHOP-47');
    assert.equal(out.started, false);
    assert.match(out.message, /No repository is set up for SHOP/);
  });

  it('text that cannot be read: nothing starts, said in words', async () => {
    const r = rig();
    r.svc = new PoResearchService({ ...(r.svc as never as { d: ResearchServiceDeps }).d, textOf: async () => undefined });
    const out = await r.svc.start('SHOP-99');
    assert.equal(out.started, false);
    assert.match(out.message, /could not be read/);
  });

  it('access is re-read at the start of every run (the Confluence token is looked up for real, not assumed)', async () => {
    const r = rig();
    await r.svc.start('SHOP-47');
    await finished(r);
    await r.svc.start('SHOP-47', { fresh: true });
    await finished(r);
    assert.equal(r.access.refreshed, 2);
  });
});

describe('Confluence without a token: said in words, the run goes on', () => {
  it('no token: the Confluence row says "Set Confluence token", the other four places are read, the run is done', async () => {
    const r = rig({ onlyStubs: PLACES.filter((p) => p !== 'confluence') });
    r.access.token = false;
    await r.svc.start('SHOP-47');
    await finished(r);
    const s = r.svc.snapshot('SHOP-47')!;
    const row = s.rows.find((x) => x.place === 'confluence')!;
    assert.equal(row.state, 'failed');
    assert.match(row.result, /Set Confluence token/);
    assert.ok(s.notes.some((n) => /Set Confluence token/.test(n)));
    assert.equal(s.rows.filter((x) => x.state === 'done').length, 4);
    assert.equal(s.status, 'done');
    assert.deepEqual(r.calls.sort(), PLACES.filter((p) => p !== 'confluence').sort());
  });

  it('token present: the real Confluence source runs and reads (the other way round)', async () => {
    const r = rig();
    r.access.token = true;
    await r.svc.start('SHOP-47');
    await finished(r);
    const row = r.svc.snapshot('SHOP-47')!.rows.find((x) => x.place === 'confluence')!;
    assert.equal(row.state, 'done');
    assert.doesNotMatch(row.result, /Set Confluence token/);
  });

  it('confluenceTokenPresent: the env source or the stored secret counts, empty and throwing sources do not', async () => {
    const src = (name: 'env' | 'secret', v: string | undefined | 'throw') => ({ name, get: async () => (v === 'throw' ? Promise.reject(new Error('locked')) : v) });
    assert.equal(await confluenceTokenPresent({}), false);
    assert.equal(await confluenceTokenPresent({ env: src('env', undefined), secret: src('secret', '   ') }), false);
    assert.equal(await confluenceTokenPresent({ env: src('env', 'abc') }), true);
    assert.equal(await confluenceTokenPresent({ env: src('env', 'throw'), secret: src('secret', 'tok') }), true);
    assert.equal(await confluenceTokenPresent({ env: src('env', 'throw') }), false);
  });
});

describe('the run is kept across a reload', () => {
  it('a new service over the same folder finds the findings, and the Definition of Ready sees the research as done on the current text', async () => {
    const root = dir();
    const a = rig({ store: new FileRunStore(root) });
    await a.svc.start('SHOP-47');
    await finished(a);
    assert.ok(readdirSync(root).some((f) => f.startsWith('SHOP-47')), 'a file was written');
    const b = rig({ store: new FileRunStore(root) }); // a reload: no live runs
    assert.equal(b.svc.runner.get('SHOP-47'), undefined);
    const s = b.svc.snapshot('SHOP-47');
    assert.equal(s?.status, 'done');
    assert.equal(s?.rows.length, 5);
    const ready = await b.svc.readiness('SHOP-47');
    assert.equal(ready.lines.find((l) => l.id === 'research')?.state, 'ok');
  });

  it('and the other way: text changed since the run makes the research stale after the reload', async () => {
    const root = dir();
    const a = rig({ store: new FileRunStore(root) });
    await a.svc.start('SHOP-47');
    await finished(a);
    const b = rig({ store: new FileRunStore(root) });
    b.text.current = { ...TEXT, what: 'Refund returned orders to the original card instead.' };
    const line = (await b.svc.readiness('SHOP-47')).lines.find((l) => l.id === 'research')!;
    assert.equal(line.state, 'open');
    assert.match(line.detail, /text changed since research ran/);
  });

  it('a run that was still going when the window closed comes back as stopped and partial, in words, never as running', async () => {
    const root = dir();
    const store = new FileRunStore(root);
    const a = rig({ store });
    await a.svc.start('SHOP-47');
    await finished(a);
    const rec = store.load('SHOP-47')!;
    store.save('SHOP-47', { ...rec, snapshot: { ...rec.snapshot, status: 'running', findings: [] } } as RunRecord);
    const s = rig({ store: new FileRunStore(root) }).svc.snapshot('SHOP-47')!;
    assert.equal(s.status, 'stopped');
    assert.equal(s.partial, true);
    assert.match(s.stoppedBecause!, /window was closed/);
    assert.equal(s.now, undefined);
  });

  it('a damaged file is no run (and is kept beside as .bad), not an error', async () => {
    const root = dir();
    writeFileSync(join(root, 'SHOP-47.run.json'), '{"textHash": "x", "snapsh', 'utf8');
    const b = rig({ store: new FileRunStore(root) });
    assert.equal(b.svc.snapshot('SHOP-47'), undefined);
    assert.ok(readdirSync(root).includes('SHOP-47.run.json.bad'));
  });

  it('a record of another ticket is never read for this one', () => {
    const root = dir();
    const store = new FileRunStore(root);
    store.save('SHOP-1', { textHash: 'h', snapshot: { ticket: 'SHOP-2', status: 'done', findings: [] } as never, blocks: {}, reports: {}, facts: { commits: [], similar: [], pages: [], superseded: [], terms: [] } });
    assert.equal(store.load('SHOP-1'), undefined);
  });
});

describe('what the person decided is kept across a reload', () => {
  /** A finished run on TEXT whose one finding is a blocker (a contradiction), as the store keeps it. */
  const blockerRecord = (store: RunStore): string => {
    const f = { id: 'contradiction:ab12', kind: 'contradiction' as const, severity: 'blocker' as const, title: 'Returns window', meaning: 'The ticket says 30 days; the product allows 14.', evidence: [{ kind: 'po-text' as const, quote: 'x' }], confidence: 'settled' as const, by: 'model' as const };
    store.save('SHOP-47', { textHash: textHash(TEXT), snapshot: { ticket: 'SHOP-47', status: 'done', partial: false, looking: [], rows: PLACES.map((place) => ({ place, state: 'done' as const, result: 'ok', blocks: 1 })), evidence: [], evidenceCount: 0, findings: [f], dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: [], sourcesLine: '', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 1 }, blocks: {}, reports: {}, facts: { commits: [], similar: [], pages: [], superseded: [], terms: [] } });
    return f.id;
  };

  it('an overrule needs a written reason, names the finding, survives a reload and reaches the PO Research section with who and why', async () => {
    const root = dir();
    const file = new JsonFile<Decisions>(join(root, 'decisions.json'), () => ({}));
    const decisions: DecisionStore = { load: () => file.read(), save: (all) => file.write(all) };
    const store = new FileRunStore(join(root, 'runs'));
    const id = blockerRecord(store);
    const a = rig({ store, decisions });
    assert.equal((await a.svc.readiness('SHOP-47')).openBlockers.length, 1, 'an open blocker before the overrule');
    assert.equal((await a.svc.overrule('SHOP-47', id, '  ', 'Pat')).ok, false);
    assert.equal((await a.svc.overrule('SHOP-47', 'nope:1', 'a real reason', 'Pat')).ok, false);
    assert.equal((await a.svc.readiness('SHOP-47')).openBlockers.length, 1, 'a refused overrule changes nothing');
    const out = await a.svc.overrule('SHOP-47', id, 'Legal confirmed 30 days.', 'Pat');
    assert.equal(out.ok, true);
    assert.equal(out.blocker, true);
    const b = rig({ store: new FileRunStore(join(root, 'runs')), decisions });
    assert.equal(b.svc.decisions('SHOP-47').overrules[0]?.reason, 'Legal confirmed 30 days.');
    assert.match(b.svc.section('SHOP-47') ?? '', /Legal confirmed 30 days\./);
    assert.match(b.svc.section('SHOP-47') ?? '', /Pat/);
    assert.match(b.svc.summary('SHOP-47') ?? '', /overruled with a reason/);
    assert.equal((await b.svc.readiness('SHOP-47')).openBlockers.length, 0, 'after the reload the overruled blocker is not open');
  });

  it('skipping needs no reason; a reason given survives a reload and is in the section the developers read', async () => {
    const root = dir();
    const file = new JsonFile<Decisions>(join(root, 'd.json'), () => ({}));
    const decisions: DecisionStore = { load: () => file.read(), save: (all) => file.write(all) };
    const a = rig({ decisions });
    assert.equal(await a.svc.skip(TEXT.key, ' ', 'Pat'), `Research is skipped on ${TEXT.key}.`);
    assert.equal(a.svc.decisions(TEXT.key).skipped?.reason, '', 'a skip with no reason records an empty reason');
    assert.match(a.svc.section(TEXT.key) ?? '', /- Research was skipped by the product owner\.$/m);
    await a.svc.skip('SHOP-47', 'A copy change with no behaviour.', 'Pat');
    const b = rig({ decisions });
    assert.equal(b.svc.decisions('SHOP-47').skipped?.reason, 'A copy change with no behaviour.');
    assert.match(b.svc.section('SHOP-47') ?? '', /A copy change with no behaviour\./);
    const line = (await b.svc.readiness('SHOP-47')).lines.find((l) => l.id === 'research')!;
    assert.equal(line.state, 'ok');
    assert.match(line.detail, /Skipped, with your reason/);
  });

  it('with nothing decided and nothing run, the section is empty (nothing is written for the developers)', () => {
    assert.equal(rig().svc.section('SHOP-47'), undefined);
  });
});

describe('Run again', () => {
  it('start with fresh reads every place again; without it a finished run for the same text is returned as it is', async () => {
    const r = rig();
    await r.svc.start('SHOP-47');
    await finished(r);
    const first = r.calls.length;
    assert.equal(first, 4);
    await r.svc.start('SHOP-47');
    await finished(r);
    assert.equal(r.calls.length, first, 'a finished run for the same text is not run twice');
    await r.svc.start('SHOP-47', { fresh: true });
    await finished(r);
    assert.equal(r.calls.length, first * 2);
  });
});

describe('Which repositories: one list in the page (the likely ones ticked), and a cancel that says so', () => {
  const TWO = [{ name: 'acme/shop-web' }, { name: 'acme/shop-api' }];

  it('the question goes to the list as the repositories (no "both" entry), with the ticket; what is ticked is researched and remembered', async () => {
    const asked: { key: string; options: string[]; likely: string[] }[] = [];
    const mem = new Map<string, string[]>();
    const r = rig({ known: () => TWO, memory: { get: (p) => mem.get(p), set: (p, v) => void mem.set(p, v) }, pickRepos: async (o) => (asked.push(o), ['shop-api']) });
    const out = await r.svc.start('SHOP-47');
    assert.equal(out.started, true);
    assert.deepEqual(asked.map((a) => [a.key, a.options]), [['SHOP-47', ['shop-web', 'shop-api']]]);
    assert.deepEqual(mem.get('SHOP'), ['acme/shop-api'], 'the answer is remembered for the project');
    await finished(r);
  });

  it('nothing ticked, Cancel, or the question taken away: nothing starts, and the answer is the plain cancelled line (never a busy run)', async () => {
    for (const answer of [undefined, []]) {
      const r = rig({ known: () => TWO, pickRepos: async () => answer });
      const out = await r.svc.start('SHOP-47');
      assert.deepEqual(out, { started: false, cancelled: true, message: RESEARCH_CANCELLED });
      assert.equal(r.svc.runner.get('SHOP-47'), undefined, 'no run was made');
    }
    const old = rig({ known: () => TWO, ask: async () => undefined });
    assert.deepEqual(await old.svc.start('SHOP-47'), { started: false, cancelled: true, message: RESEARCH_CANCELLED }, 'the one-answer question cancelled says the same');
    assert.equal(RESEARCH_CANCELLED, 'Research cancelled. Run it again or skip it.');
  });
});
