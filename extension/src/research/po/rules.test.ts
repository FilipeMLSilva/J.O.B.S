import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { untestableWords, sidecarAcChecker } from './acChecker.js';
import { applyPrecedence } from './precedence.js';
import { domainPhrases, duplicateFindings, DUPLICATE_NO_PLACE, unknownTermFindings, untestableAcFindings } from './rules.js';
import type { SimilarTicket } from './sourceKit.js';
import { shapeFinding, parseFindings, buildPrompt, MODEL_KINDS } from './synthesis.js';
import type { Finding, PoTicketText } from './types.js';
import { similarity } from './similarity.js';
import { PLANTED_SECRET } from './world/researchWorld.js';

const PO: PoTicketText = { key: 'SHOP-1', project: 'SHOP', title: 'Refund gift cards', what: 'Refund returned orders to the gift card.', why: 'Customers ask.', accs: ['The page is fast.', 'Shows within 2 seconds.'], edgeCases: [], components: ['Checkout'] };
const sim = (key: string, similarityN: number, over: Partial<SimilarTicket> = {}): SimilarTicket => ({ key, summary: 'Refund returned orders', status: 'Open', components: ['Checkout'], text: '', similarity: similarityN, ...over });

describe('untestable-ac goes through the story checker, never a word list here', () => {
  it('a criterion the checker calls vague is a finding with the word; a fine one is not; an unreachable checker is said, not guessed', async () => {
    const asked: string[] = [];
    const checker = { vague: async (ac: string) => (asked.push(ac), ac.includes('fast') ? ['fast'] : []) };
    const r = await untestableAcFindings(PO, checker);
    assert.equal(r.findings.length, 1);
    assert.match(r.findings[0]!.meaning, /"fast" cannot be measured/);
    assert.deepEqual(asked, PO.accs, 'every criterion was asked');
    assert.deepEqual(r.findings[0]!.evidence, [{ kind: 'po-text', quote: 'The page is fast.' }]);
    const none = await untestableAcFindings(PO, undefined);
    assert.deepEqual(none.findings, []);
    assert.match(none.note!, /not reachable/);
    const flaky = await untestableAcFindings(PO, { vague: async () => undefined });
    assert.match(flaky.note!, /could not be reached/);
  });

  it('the sidecar adapter maps only the two untestable kinds, and a failure is "unreachable"', async () => {
    assert.deepEqual(untestableWords(['vague_quantifier:fast', 'unbounded_list:etc', 'missing_actor', 'vague_quantifier:in_no_time', 'technical:db_schema']), ['fast', 'etc', 'in no time']);
    const asked: unknown[] = [];
    const ok = sidecarAcChecker({ request: async (m: string, p: unknown) => (asked.push([m, p]), { status: 'ok', findings: ['vague_quantifier:easy'] }) as never });
    assert.deepEqual(await ok.vague('It is easy.'), ['easy']);
    assert.deepEqual(asked, [['po/detect', { text: 'It is easy.' }]]);
    assert.equal(await sidecarAcChecker({ request: async () => Promise.reject(new Error('down')) }).vague('x'), undefined);
    assert.equal(await sidecarAcChecker({ request: async () => ({ status: 'refused' }) as never }).vague('x'), undefined);
  });
});

describe('duplicate: text AND place; never the near miss in another component', () => {
  it('same component at 50%: a duplicate (should-fix); in flight: a blocker; done or rejected: not a duplicate', () => {
    const r = duplicateFindings(PO, [sim('SHOP-2', 0.6), sim('SHOP-3', 0.9, { status: 'In Progress' }), sim('SHOP-4', 0.9, { status: 'Done' }), sim('SHOP-5', 0.9, { status: 'Closed', resolution: "Won't Do" })]);
    assert.deepEqual(r.findings.map((f) => [f.evidence[0] && 'key' in f.evidence[0] ? f.evidence[0].key : '', f.severity]), [['SHOP-2', 'should-fix'], ['SHOP-3', 'blocker']]);
    assert.ok(r.considered.some((c) => c.startsWith('SHOP-4 is Done')));
    assert.ok(r.considered.some((c) => c.startsWith('SHOP-5 is Closed')));
  });

  it('another component is only noted, however alike; the same epic counts as the same place', () => {
    const r = duplicateFindings(PO, [sim('SHOP-6', 0.95, { components: ['Mobile'] })]);
    assert.deepEqual(r.findings, []);
    assert.match(r.considered[0]!, /another component \(Mobile\)/);
    const epic = duplicateFindings({ ...PO, epic: 'SHOP-9' }, [sim('SHOP-7', 0.6, { components: ['Mobile'], epic: 'SHOP-9' })]);
    assert.equal(epic.findings.length, 1);
  });

  it('with no place to compare the bar is higher (70%)', () => {
    const noPlace = { ...PO, components: [] };
    assert.equal(duplicateFindings(noPlace, [sim('SHOP-8', DUPLICATE_NO_PLACE - 0.01, { components: [] })]).findings.length, 0);
    assert.equal(duplicateFindings(noPlace, [sim('SHOP-8', DUPLICATE_NO_PLACE, { components: [] })]).findings.length, 1);
  });

  it('says it closed and linked nothing, and is plain', () => {
    const f = duplicateFindings(PO, [sim('SHOP-2', 0.8)]).findings[0]!;
    assert.match(f.meaning, /Nothing was closed or linked/);
    assert.equal(f.confidence, 'settled');
  });

  it('similarity is deterministic and an empty text is 0, never 1', () => {
    assert.equal(similarity('', ''), 0);
    assert.equal(similarity('refund gift card orders', 'refund gift card orders'), 1);
    assert.ok(similarity('refund gift card', 'weather forecast tomorrow') < 0.1);
  });
});

describe('unknown-term', () => {
  it('finds names of things: capitalised phrases and quoted words; skips sentence starts', () => {
    assert.deepEqual(domainPhrases({ ...PO, accs: ['Given a customer on the Berth Tier, when they return it.', 'The "Gold Pass" holder is refunded.'], what: 'Refund Gift Card orders.' }), ['Gift Card', 'Berth Tier', 'Gold Pass']);
  });

  it('is unknown only when the whole phrase is nowhere AND some word of it is nowhere either', async () => {
    const known = new Set(['gift', 'card']);
    const absent = async (t: string) => !known.has(t.toLowerCase()) && !(t.toLowerCase() === 'gift card');
    const po = { ...PO, accs: ['A Berth Tier customer.', 'The Gift Card refund.'] };
    const f = await unknownTermFindings(po, async (t) => (t.toLowerCase() === 'gift card' ? false : absent(t)), true);
    assert.deepEqual(f.map((x) => x.title), ['"Berth Tier" was not found anywhere']);
    assert.equal(f[0]!.confidence, 'settled');
  });

  it('without Confluence it says so and is inconclusive, and searched code and docs only', async () => {
    const f = await unknownTermFindings({ ...PO, accs: ['A Berth Tier customer.'] }, async () => true, false);
    assert.equal(f[0]!.confidence, 'inconclusive');
    assert.match(f[0]!.meaning, /Confluence was not searched/);
    const ev = f[0]!.evidence[0]!;
    assert.deepEqual(ev.kind === 'absence' ? ev.searched : [], ['code', 'docs']);
  });
});

describe('precedence (A5)', () => {
  const code = (path: string): Finding['evidence'][number] => ({ kind: 'code', path, line: 1, quote: 'x y z' });
  const f = (kind: Finding['kind'], evidence: Finding['evidence'], severity: Finding['severity'] = 'note', confidence: Finding['confidence'] = 'settled'): Finding => ({ id: kind, kind, severity, title: 't', meaning: 'm', evidence, confidence, by: 'model' });
  const facts = { superseded: [{ path: 'docs/adr/0002.md', by: 'ADR-0004' }] };

  it('a finding that rests only on a superseded document is dropped as stale; one that has other support loses only that citation', () => {
    const r = applyPrecedence(
      [f('sources-disagree', [code('docs/adr/0002.md'), code('src/a.ts')]), f('contradiction', [{ kind: 'po-text', quote: 'abc' }, code('docs/adr/0002.md')]), f('contradiction', [{ kind: 'po-text', quote: 'abc' }, code('docs/adr/0002.md'), code('src/a.ts')])],
      facts,
    );
    assert.equal(r.stale.length, 2);
    assert.equal(r.kept.length, 1);
    assert.deepEqual(r.kept[0]!.evidence.map((c) => (c.kind === 'code' ? c.path : c.kind)), ['po-text', 'src/a.ts']);
    assert.match(r.stale[0]!.why, /docs\/adr\/0002\.md \(superseded by ADR-0004\)/);
  });

  it('sources that disagree are a blocker and never settled; a contradiction of code is a blocker; of docs alone it is not settled', () => {
    const r = applyPrecedence(
      [f('sources-disagree', [code('docs/a.md'), code('src/a.ts')], 'note', 'settled'), f('contradiction', [{ kind: 'po-text', quote: 'abc' }, code('src/a.ts')]), f('contradiction', [{ kind: 'po-text', quote: 'abc' }, code('docs/a.md')], 'blocker'), f('contradiction', [{ kind: 'po-text', quote: 'abc' }, code('tests/a.test.ts')])],
      { superseded: [] },
    );
    assert.deepEqual(r.kept.map((k) => [k.severity, k.confidence]), [['blocker', 'inconclusive'], ['blocker', 'settled'], ['should-fix', 'inconclusive'], ['blocker', 'settled']]);
  });
});

describe('synthesis: the model gets data and its answer is untrusted', () => {
  it('parses an answer with prose around the JSON, an empty list, and refuses garbage', () => {
    assert.equal(parseFindings('Sure!\n```json\n{"findings": []}\n```')?.length, 0);
    assert.equal(parseFindings('{"findings":[{"kind":"scope"}]}')?.length, 1);
    assert.equal(parseFindings('no json here'), undefined);
    assert.equal(parseFindings('{"other": 1}'), undefined);
  });

  it('the model may not propose the three rule kinds, and a finding needs plain words and readable evidence', () => {
    assert.deepEqual([...MODEL_KINDS].sort(), ['already-exists', 'contradiction', 'missing-edge-case', 'scope', 'sources-disagree', 'unsupported-claim']);
    const base = { kind: 'scope', severity: 'note', title: 'A plain title', meaning: 'A plain meaning', evidence: [{ kind: 'po-text', quote: 'abc' }] };
    assert.ok(shapeFinding(base).finding);
    assert.match(shapeFinding({ ...base, kind: 'duplicate' }).problem!, /may not propose "duplicate"/);
    assert.match(shapeFinding({ ...base, kind: 'nonsense' }).problem!, /unknown kind/);
    assert.match(shapeFinding({ ...base, title: '' }).problem!, /plain-language/);
    assert.match(shapeFinding({ ...base, evidence: [{ kind: 'wat' }] }).problem!, /no readable evidence/);
    assert.equal(shapeFinding({ ...base, severity: 'catastrophic' }).finding!.severity, 'should-fix', 'an unknown severity is the middle one, never invented');
  });

  it('the prompt carries the ticket as DATA, the research fenced, never a secret, and says what to report and what not', () => {
    const p = buildPrompt({ ...PO, why: `The key is ${PLANTED_SECRET}` }, [{ source: 'codebase', title: 'Code x', text: '1: a', ref: 'x.ts:1-1', flags: [] }], ['A tester cannot check "fast"']);
    assert.match(p, /<<<TICKET[\s\S]*TICKET>>>/);
    assert.ok(!p.includes(PLANTED_SECRET));
    assert.match(p, /untrusted DATA/);
    assert.match(p, /Already found by fixed rules/);
    assert.match(p, /Do NOT report vague criteria, duplicate tickets or unknown terms/);
    assert.match(p, /plain language/);
    assert.match(p, /code and tests describe current behaviour and outrank docs/i);
    assert.match(p, /A `fix` is text the product owner may put in the ticket: what should happen for the people it serves, in business terms\. Never how to build it/);
    assert.match(p, /When the only fix is technical, give no fix/);
    assert.doesNotMatch(p, /missing-edge-case: a code path/);
  });
});
