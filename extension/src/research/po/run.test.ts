import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import type { CommandRunner } from '../../wizard/ports.js';
import type { ResearchBlock, ResearchSource } from '../sources.js';
import { MemoryRunStore, ResearchRun, ResearchRunner, type RunDeps } from './run.js';
import { emptyReport, type ResearchEnv } from './sourceKit.js';
import type { ResearchModel } from './synthesis.js';
import { PLACES, type PlaceId, type PoTicketText, type RunSnapshot } from './types.js';
import { buildWorld } from './world/researchWorld.js';

const never: CommandRunner = { run: async () => ({ code: 1, stdout: '', stderr: 'no process in this test' }) };
const PO: PoTicketText = { key: 'SHOP-47', project: 'SHOP', title: 'Refund gift card returns', what: 'Refund returned orders to the gift card.', why: 'Customers ask.', accs: ['The page is fast.'], edgeCases: [] };

const block = (source: ResearchBlock['source'], ref: string, text: string): ResearchBlock => ({ source, title: `T ${ref}`, text, ref, flags: [] });

/** Canned sources: each place answers with its blocks and a one-line result; `hook` runs inside the place (to press Answer now / Stop). */
function stubs(over: { hook?: (p: PlaceId) => void | Promise<void>; calls?: PlaceId[]; blocks?: Partial<Record<PlaceId, ResearchBlock[]>>; boom?: PlaceId; hang?: PlaceId } = {}): RunDeps['sourceFor'] {
  return (place: PlaceId, env: ResearchEnv): ResearchSource => ({
    id: place,
    async gather() {
      over.calls?.push(place);
      await over.hook?.(place);
      if (over.hang === place) await new Promise(() => undefined);
      if (over.boom === place) throw new Error('simulated failure');
      const blocks = over.blocks?.[place] ?? [block(place === 'jira-related' ? 'jira-related' : place === 'confluence' ? 'confluence' : place === 'repo-docs' ? 'repo-docs' : place === 'codebase' ? 'codebase' : 'code-history', `ref-${place}`, `text of ${place}`)];
      const r = (env.reports[place] = emptyReport());
      r.oneLine = `${place} found ${blocks.length}`;
      r.citation = blocks[0]?.ref ?? '';
      return blocks;
    },
  });
}

const NO_FINDINGS: ResearchModel = { ask: async () => '{"findings":[]}' };

function deps(over: Partial<RunDeps> = {}): RunDeps {
  return { ticket: PO, repos: [], sync: false, runner: never, store: new MemoryRunStore(), sourceFor: stubs(), model: NO_FINDINGS, ...over };
}

describe('the live run: places in order, evidence growing, said before it starts', () => {
  it('plan() states the places and the model calls before anything runs', () => {
    const run = new ResearchRun(deps());
    const plan = run.plan();
    assert.deepEqual(plan.places, PLACES);
    assert.equal(plan.plannedModelCalls, 1);
    assert.equal(plan.maxModelCalls, 2);
    assert.match(plan.looking[0]!, /Refund gift card returns/);
    assert.equal(run.snapshot().status, 'pending');
    assert.ok(run.snapshot().rows.every((r) => r.state === 'next'));
  });

  it('each place goes next -> reading -> done in the frame\'s order, "now in <place>, k of 5", Evidence "n so far"', async () => {
    const run = new ResearchRun(deps({ question: 'where the postcode is checked' }));
    const seen: RunSnapshot[] = [];
    run.onChange((s) => seen.push(s));
    const done = await run.start();
    const reading = seen.filter((s) => s.now).map((s) => `${s.now!.place} ${s.now!.k}/${s.now!.n}`);
    assert.deepEqual([...new Set(reading)], ['code-history 1/5', 'codebase 2/5', 'repo-docs 3/5', 'confluence 4/5', 'jira-related 5/5']);
    const at = (place: PlaceId): string[] => seen.map((s) => s.rows.find((r) => r.place === place)!.state);
    assert.deepEqual([...new Set(at('confluence'))], ['next', 'reading', 'done']);
    const counts = seen.map((s) => s.evidenceCount);
    assert.deepEqual(counts, [...counts].sort((a, b) => a - b), 'the evidence only grows');
    assert.equal(done.evidenceCount, 5);
    assert.equal(done.looking[0], 'where the postcode is checked');
    assert.equal(done.status, 'done');
    assert.equal(done.now, undefined);
    assert.equal(done.sourcesRead.length, 5);
    assert.match(done.sourcesLine, /1 commit, 1 code match/);
    assert.ok(done.finishedAt !== undefined);
  });

  it('a source that throws is a failed row in words and the rest still runs; one that hangs is stopped at its timeout', async () => {
    const run = new ResearchRun(deps({ sourceFor: stubs({ boom: 'codebase', hang: 'confluence' }), placeTimeoutMs: 60 }));
    const s = await run.start();
    const row = (p: PlaceId) => s.rows.find((r) => r.place === p)!;
    assert.equal(row('codebase').state, 'failed');
    assert.match(row('codebase').result, /could not be read/);
    assert.equal(row('confluence').state, 'failed');
    assert.match(row('confluence').result, /took too long/);
    assert.equal(row('jira-related').state, 'done');
    assert.equal(s.partial, true, 'a failed place makes the answer partial');
    assert.equal(s.status, 'done');
  });
});

describe('Answer now, Stop', () => {
  it('Answer now drafts from what is found so far, once, and marks it partial; places not read stay next', async () => {
    const asked: string[] = [];
    const calls: PlaceId[] = [];
    let run!: ResearchRun;
    run = new ResearchRun(deps({ model: { ask: async (p) => (asked.push(p), '{"findings":[]}') }, sourceFor: stubs({ calls, hook: (p) => (p === 'codebase' ? run.answerNow() : undefined) }) }));
    const s = await run.start();
    assert.equal(s.status, 'answered-now');
    assert.equal(s.partial, true);
    assert.deepEqual(calls, ['code-history', 'codebase'], 'the places after the press were not read');
    assert.deepEqual(s.rows.map((r) => r.state), ['done', 'done', 'next', 'next', 'next']);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /ref-codebase/);
    assert.ok(!asked[0]!.includes('ref-confluence'), 'only what was found so far');
    assert.equal(s.modelCalls.used, 1);
  });

  it('Stop ends the run, sends nothing to the model, and keeps what the fixed rules found', async () => {
    let asked = 0;
    let run!: ResearchRun;
    run = new ResearchRun(deps({ model: { ask: async () => (asked++, '{"findings":[]}') }, acChecker: { vague: async (ac) => (ac.includes('fast') ? ['fast'] : []) }, sourceFor: stubs({ hook: (p) => (p === 'codebase' ? run.stop() : undefined) }) }));
    const s = await run.start();
    assert.equal(s.status, 'stopped');
    assert.equal(asked, 0);
    assert.equal(s.modelCalls.used, 0);
    assert.deepEqual(s.findings.map((f) => f.kind), ['untestable-ac'], 'the fixed rule\'s finding is kept');
    assert.match(s.stoppedBecause!, /Stopped\. What the fixed checks found is kept/);
    assert.equal(s.partial, true);
  });

  it('pressing either before it runs, or after it finished, does nothing', async () => {
    const run = new ResearchRun(deps());
    run.answerNow();
    run.stop();
    const s = await run.start();
    assert.equal(s.status, 'done');
    run.stop();
    assert.equal(run.snapshot().status, 'done');
  });
});

describe('the model: counted, budgeted, never trusted', () => {
  it('a day cap that is used stops BEFORE the model call and says how far it got', async () => {
    let asked = 0;
    const s = await new ResearchRun(deps({ model: { ask: async () => (asked++, '{"findings":[]}') }, limits: { maxModelRequestsPerRun: 3, maxModelRequestsPerDay: 50 }, usedToday: () => 50 })).start();
    assert.equal(asked, 0);
    assert.equal(s.status, 'budget-stopped');
    assert.match(s.stoppedBecause!, /today's cap of 50 model requests is used \(50\)\. 5 of 5 places were read/);
  });

  it('0 means no limit; a cap with room lets the call through and the day counter is told', async () => {
    let counted = 0;
    const s = await new ResearchRun(deps({ limits: { maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 0 }, usedToday: () => 999, onModelCall: () => counted++ })).start();
    assert.equal(s.status, 'done');
    assert.equal(counted, 1);
  });

  it('an unreadable answer is repaired with ONE more call; still unreadable: the fixed checks only, said in words', async () => {
    const answers = ['not json', '{"findings":[]}'];
    const asked: string[] = [];
    const ok = await new ResearchRun(deps({ model: { ask: async (p) => (asked.push(p), answers.shift()!) } })).start();
    assert.equal(ok.modelCalls.used, 2);
    assert.match(asked[1]!, /Your last answer could not be read/);
    assert.equal(ok.partial, false);
    const bad = await new ResearchRun(deps({ model: { ask: async () => 'still not json' } })).start();
    assert.equal(bad.modelCalls.used, 2, 'never a third');
    assert.equal(bad.partial, true);
    assert.match(bad.stoppedBecause!, /could not be read/);
  });

  it('a per-run cap of 1 forbids the repair call', async () => {
    let asked = 0;
    const s = await new ResearchRun(deps({ model: { ask: async () => (asked++, 'nope') }, limits: { maxModelRequestsPerRun: 1, maxModelRequestsPerDay: 0 } })).start();
    assert.equal(asked, 1);
    assert.match(s.stoppedBecause!, /cap of 1 model requests per run is reached/);
  });

  it('a model that throws, no model, and a secret in the prompt are each said in words; the fixed checks still answer', async () => {
    const acChecker = { vague: async (ac: string) => (ac.includes('fast') ? ['fast'] : []) };
    const threw = await new ResearchRun(deps({ acChecker, model: { ask: async () => Promise.reject(new Error('no model is available')) } })).start();
    assert.match(threw.stoppedBecause!, /The model could not answer \(no model is available\)/);
    assert.equal(threw.findings.length, 1);
    const none = await new ResearchRun(deps({ acChecker, model: undefined })).start();
    assert.equal(none.partial, true);
    assert.match(none.stoppedBecause!, /No model was available/);
    let sent = 0;
    const secret = await new ResearchRun(deps({ acChecker, model: { ask: async () => (sent++, '{"findings":[]}'), hasSecret: async () => true } })).start();
    assert.equal(sent, 0);
    assert.match(secret.stoppedBecause!, /secret-shaped value, so nothing was sent/);
  });
});

describe('resumable', () => {
  it('a stopped run resumes where it was: places already read are not read again; changed text is a different run', async () => {
    const store = new MemoryRunStore();
    const first: PlaceId[] = [];
    let run!: ResearchRun;
    run = new ResearchRun(deps({ store, sourceFor: stubs({ calls: first, hook: (p) => (p === 'repo-docs' ? run.stop() : undefined) }) }));
    const stopped = await run.start();
    assert.equal(stopped.status, 'stopped');
    assert.deepEqual(first, ['code-history', 'codebase', 'repo-docs']);
    const second: PlaceId[] = [];
    const resumed = await new ResearchRun(deps({ store, sourceFor: stubs({ calls: second }) })).start();
    assert.deepEqual(second, ['confluence', 'jira-related'], 'only the places not done');
    assert.equal(resumed.status, 'done');
    assert.equal(resumed.evidenceCount, 5, 'the evidence of the first part is kept');
    const again: PlaceId[] = [];
    await new ResearchRun(deps({ store, sourceFor: stubs({ calls: again }) })).start();
    assert.deepEqual(again, [], 'a finished run for the same text is returned as it was');
    const edited: PlaceId[] = [];
    await new ResearchRun(deps({ store, ticket: { ...PO, accs: ['The page loads in 2 seconds.'] }, sourceFor: stubs({ calls: edited }) })).start();
    assert.equal(edited.length, 5, 'new text: the research is stale and is done again');
  });

  it('start({ fresh }) re-reads everything', async () => {
    const store = new MemoryRunStore();
    await new ResearchRun(deps({ store })).start();
    const calls: PlaceId[] = [];
    await new ResearchRun(deps({ store, sourceFor: stubs({ calls }) })).start({ fresh: true });
    assert.equal(calls.length, 5);
  });
});

describe('one agent per ticket', () => {
  it('two tickets researched at once never see each other\'s text', async () => {
    const asked: Record<string, string> = {};
    const mk = (key: string, what: string): RunDeps => deps({ ticket: { ...PO, key, title: `Title of ${key}`, what, accs: [] }, model: { ask: async (p) => ((asked[key] = p), '{"findings":[]}') }, sourceFor: stubs({ blocks: { codebase: [block('codebase', `only-${key}.ts:1-1`, `code for ${key}`)] } }) });
    const runner = new ResearchRunner();
    const a = runner.run(mk('SHOP-1', 'alpha secret plan'));
    const b = runner.run(mk('SHOP-2', 'beta other plan'));
    await Promise.all([a.start(), b.start()]);
    assert.ok(asked['SHOP-1']!.includes('alpha secret plan') && asked['SHOP-1']!.includes('only-SHOP-1.ts'));
    assert.ok(asked['SHOP-2']!.includes('beta other plan') && asked['SHOP-2']!.includes('only-SHOP-2.ts'));
    assert.ok(!asked['SHOP-1']!.includes('beta') && !asked['SHOP-1']!.includes('SHOP-2'), 'no bleed into the first');
    assert.ok(!asked['SHOP-2']!.includes('alpha') && !asked['SHOP-2']!.includes('SHOP-1'), 'no bleed into the second');
    assert.deepEqual(runner.keys().sort(), ['SHOP-1', 'SHOP-2']);
  });

  it('the same ticket and text is the same run; new text is a new run', () => {
    const runner = new ResearchRunner();
    const one = runner.run(deps());
    assert.equal(runner.run(deps()), one);
    assert.notEqual(runner.run(deps({ ticket: { ...PO, why: 'Changed.' } })), one);
    assert.equal(runner.get('SHOP-47')!.snapshot().ticket, 'SHOP-47');
  });
});

describe('the temporary checkout', () => {
  const made: ReturnType<typeof buildWorld>[] = [];
  after(() => made.forEach((w) => w.cleanup()));

  it('is removed even when a place blows up, and a repository that cannot be opened is said in words', async () => {
    const w = buildWorld();
    made.push(w);
    const log: string[] = [];
    const s = await new ResearchRun({ ticket: w.ticket, repos: w.known, sync: false, runner: w.runner, jira: w.jira, model: NO_FINDINGS, log: (l) => log.push(l), sourceFor: (p, env) => (p === 'confluence' ? { id: 'confluence', gather: async () => Promise.reject(new Error('boom')) } : p === 'jira-related' ? stubs()!(p, env) : undefined) }).start();
    assert.equal(s.rows.find((r) => r.place === 'confluence')!.state, 'failed');
    const root = /temp root (.+)$/.exec(log.find((l) => l.includes('temp root')) ?? '')?.[1];
    assert.ok(root && !existsSync(root), 'the temp root is gone');
    assert.ok(s.notes.some((n) => /not fetched/.test(n)), 'sync off: the person is told the code may be a little old');
    const bad = await new ResearchRun({ ticket: w.ticket, repos: [{ name: 'acme/missing' }], sync: false, runner: w.runner, model: NO_FINDINGS }).start();
    const code = bad.rows.filter((r) => ['code-history', 'codebase', 'repo-docs'].includes(r.place));
    assert.ok(code.every((r) => r.state === 'failed' && /no local checkout and no address/.test(r.result)), 'the code places fail in words');
  });
});
