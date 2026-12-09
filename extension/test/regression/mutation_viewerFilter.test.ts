// Mutation-killing tests for src/viewers/filter.ts (TESTING.md: named mutation_<area>; do not edit by hand except for a mutant).
// Each test pins one behaviour a mutant of the lexer, parser, matcher, stemmer, index or suggestion code would change.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIndex, containment, editDistanceAtMostOne, filterItems, hayOf, normalise, parseQuery, prFilterItem, relevance, setSynonyms, stem, ticketFilterItem, type FilterItem } from '../../src/viewers/filter';

const mk = (id: string, o: Partial<FilterItem> = {}): FilterItem => ({ id, title: id, ...o });
const ids = (items: FilterItem[], q: string, ctx: { me?: string; semantic?: boolean } = {}): string[] => filterItems(items, q, ctx).ids;
const err = (q: string): string | undefined => {
  const p = parseQuery(q);
  return p.ok ? undefined : p.error;
};
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

// ------------------------------------------------------------------------------------------------------------ lexer

test('a phrase keeps an escaped quote; an unclosed quote is an error everywhere', () => {
  const items = [mk('a', { title: 'say a"b now' }), mk('b', { title: 'say ab now' })];
  assert.deepEqual(ids(items, '"a\\"b"'), ['a']);
  assert.equal(err('"a\\"b'), 'A quote is not closed.');
  assert.equal(err('status:"In'), 'A quote is not closed.');
  assert.equal(err('x "'), 'A quote is not closed.');
  assert.equal(err('"abc\\'), 'A quote is not closed.');
});

test('regex literals: a slash in a class or escaped, flags, and // or an unclosed / is a plain word', () => {
  const items = [mk('x1', { title: 'a/x' }), mk('x2', { title: 'ax' }), mk('x3', { title: 'a/b' }), mk('x4', { title: 'see http://y' }), mk('x5', { title: 'foo in /usr' }), mk('x6', { title: 'foo usr' })];
  assert.deepEqual(ids(items, '/[/]x/'), ['x1']);
  assert.deepEqual(ids(items, '/a\\/b/'), ['x3']);
  assert.deepEqual(ids(items, '/^AX$/i'), ['x2']);
  assert.deepEqual(ids(items, '/^AX$/'), []);
  assert.deepEqual(ids(items, '//'), ['x4'], 'an empty regex is the word //');
  assert.deepEqual(ids(items, 'foo /usr'), ['x5'], 'an unclosed slash is a word');
  assert.deepEqual(ids(items, '/[a/'), [], 'an unclosed class is a word, not a throw');
  const p = parseQuery('foo /usr');
  assert.ok(p.ok && p.words.join('|') === 'foo|/usr');
});

test('single & and | work glued to their neighbours', () => {
  const items = [mk('A', { key: 'ABC-1', title: 'one', status: 'In Progress' }), mk('B', { key: 'ABC-104', title: 'two', status: 'Review' })];
  assert.deepEqual(ids(items, 'ABC-1&status:progress'), ['A']);
  assert.deepEqual(ids(items, 'ABC-1|ABC-104'), ['A', 'B']);
  assert.deepEqual(ids(items, 'ABC-1&&status:progress'), ['A']);
  assert.deepEqual(ids(items, 'ABC-1||ABC-104'), ['A', 'B']);
});

test('fields: a value may hold a slash, an unclosed /, any case of the name, and a field name only counts before a colon', () => {
  const items = [
    mk('a', { branch: 'feature/x', title: 'keyboard layout', status: 'Review' }),
    mk('b', { branch: 'feature/y', title: 'whiteboard key notes', status: 'Done' }),
    mk('c', { title: 'in /usr/bin', repo: 'acme/widget' }),
  ];
  assert.deepEqual(ids(items, 'branch:feature/x'), ['a']);
  assert.deepEqual(ids(items, 'title:/usr'), ['c'], 'an unclosed regex value is the text');
  assert.deepEqual(ids(items, 'STATUS:review'), ['a']);
  assert.deepEqual(ids(items, 'keyboard'), ['a'], 'a word that starts with a field name is one word');
  assert.deepEqual(ids(items, 'repo:acme/widget'), ['c']);
  assert.deepEqual(ids(items, 'title:/^key/i'), ['a']);
  assert.match(err('title:/(/') ?? '', /^Invalid regex/);
  assert.deepEqual(ids(items, 'unknown:thing'), []);
});

test('AND, OR and NOT are operators only in capitals; the lower-case words are text', () => {
  const items = [mk('a', { title: 'fix and test' }), mk('b', { title: 'fix only' })];
  assert.deepEqual(ids(items, 'fix and test'), ['a']);
  assert.deepEqual(ids(items, 'fix OR test'), ['a', 'b']);
  assert.deepEqual(ids(items, 'fix AND NOT test'), ['b']);
  assert.deepEqual(ids(items, 'fix & !test'), ['b']);
});

// ----------------------------------------------------------------------------------------------------------- parser

test('every syntax error says what is wrong', () => {
  assert.equal(err('(a'), 'A ( is not closed: add a ).');
  assert.equal(err('a)'), 'A ) has no matching (.');
  assert.equal(err(')'), 'A ) has no matching (.');
  assert.equal(err('a ||'), 'Expected a term after ||.');
  assert.equal(err('a &&'), 'Expected a term after &&.');
  assert.equal(err('!'), 'Expected a term after !.');
  assert.equal(err('NOT'), 'Expected a term after !.');
  assert.equal(err('()'), 'Empty parentheses.');
  assert.equal(err('|| a'), 'Expected a term before ||.');
  assert.equal(err('&& a'), 'Expected a term before &&.');
  assert.equal(err('('), 'The query ends early.');
  assert.equal(err('a && (b'), 'A ( is not closed: add a ).');
});

test('an empty or blank query is no filter; the length limits are exact', () => {
  for (const q of ['', '   ', '\t']) {
    const p = parseQuery(q);
    assert.deepEqual(p.ok && [p.node, p.plain, p.words], [undefined, true, []]);
  }
  assert.equal(err('a'.repeat(500)), undefined);
  assert.equal(err('a'.repeat(501)), 'The filter is too long (over 500 characters).');
  assert.equal(err(`/${'a'.repeat(200)}/`), undefined);
  assert.equal(err(`/${'a'.repeat(201)}/`), `The regex /${'a'.repeat(20)}…/ is too long (over 200 characters).`);
});

test('an invalid regex says so in plain words, with the pattern and flags', () => {
  const a = err('/(/') ?? '';
  assert.match(a, /^Invalid regex \/\(\/: \S/);
  assert.doesNotMatch(a, /Invalid regular expression/);
  assert.doesNotMatch(a, /\/\(\/: \/\(\//, 'the pattern is not said twice');
  const b = err('/a{2,1}/') ?? '';
  assert.match(b, /^Invalid regex \/a\{2,1\}\/: [A-Za-z]/);
  assert.doesNotMatch(b, /\/a\{2,1\}\/: \/a/);
  const c = err('/a/z') ?? '';
  assert.match(c, /^Invalid regex \/a\/z: /);
  assert.equal(parseQuery('/a/gi').ok, true, 'g and y are accepted and ignored');
});

test('a ticket key and a #number are their own terms, so they are not free text', () => {
  const a = parseQuery('ABC-12');
  const b = parseQuery('#12');
  const c = parseQuery('x#12');
  const d = parseQuery('#12abc');
  const e = parseQuery('#1 "a b" c');
  assert.ok(a.ok && !a.plain && a.words.length === 0);
  assert.ok(b.ok && !b.plain && b.words.length === 0);
  assert.ok(c.ok && c.plain && c.words[0] === 'x#12');
  assert.ok(d.ok && d.plain && d.words[0] === '#12abc');
  assert.ok(e.ok && !e.plain && e.words.join('|') === 'a b|c', 'phrases and words are free text, #1 is not');
  const items = [mk('n12', { number: 12, title: 'plain' }), mk('n99', { number: 99, title: 'see #12 and x#12 and #12abc' })];
  assert.deepEqual(ids(items, '#12'), ['n12'], '#12 is the number, not the text');
  assert.deepEqual(ids(items, 'x#12'), ['n99']);
  assert.deepEqual(ids(items, '#12abc'), ['n99']);
  assert.deepEqual(ids(items, '"x#12" || #99'), ['n99']);
});

test('implicit AND joins phrases and regexes, and a term after ) or a phrase', () => {
  const items = [mk('a', { title: 'fix pagination in lists' }), mk('b', { title: 'fix only' })];
  assert.deepEqual(ids(items, '"fix" "pagination"'), ['a']);
  assert.deepEqual(ids(items, '/fix/ /pagin/'), ['a']);
  assert.deepEqual(ids(items, '(fix) pagination'), ['a']);
  assert.deepEqual(ids(items, '"fix" /pagin/'), ['a']);
  assert.deepEqual(ids(items, '!(pagination) fix'), ['b']);
});

// ---------------------------------------------------------------------------------------------------------- matcher

test('a key matches whole: not inside a longer key, a word, or a longer number; anywhere else it counts', () => {
  const t = (title: string, branch?: string) => mk('x', { title, ...(branch ? { branch } : {}) });
  const hit = (title: string, q = 'ABC-1', branch?: string) => ids([t(title, branch)], q).length === 1;
  assert.ok(hit('ABC-1 first'), 'at the start');
  assert.ok(hit('[ABC-1] x'), 'in brackets');
  assert.ok(hit('see ABC-1'), 'at the end');
  assert.ok(hit('abc-1 lower'), 'any case');
  assert.ok(hit('ABC-1.'), 'before a full stop');
  assert.ok(hit('ABC-1-rate-limit'), 'before a hyphen and a word');
  assert.ok(hit('ABC-10 and ABC-1'), 'the second occurrence counts');
  assert.ok(!hit('ABC-10 only'), 'ABC-10 is not ABC-1');
  assert.ok(!hit('XABC-1'), 'a letter before');
  assert.ok(!hit('9ABC-1'), 'a digit before');
  assert.ok(!hit('_ABC-1'), 'an underscore before');
  assert.ok(!hit('-ABC-1'), 'a hyphen before');
  assert.ok(!hit('ABC-1x'), 'a letter after');
  assert.ok(!hit('ABC-1_'), 'an underscore after');
  assert.ok(!hit('ABC-1-2'), 'a hyphen and a digit after');
  assert.ok(hit('nothing here', 'ABC-1', 'feature/ABC-1-rate-limiter'), 'the branch counts');
  assert.ok(!hit('nothing here', 'ABC-1', 'feature/ABC-12-x'));
  assert.ok(ids([mk('k', { key: 'ABC-1' })], 'abc-1').length === 1, 'the item key, any case');
  assert.ok(ids([mk('k', { key: 'ABC-12' })], 'ABC-1').length === 0);
});

test('assignee:me is the signed-in user exactly; other fields keep the word me', () => {
  const items = [mk('a', { person: 'bob', title: 'call me' }), mk('b', { person: 'bobby', title: 'x' }), mk('c', { person: 'carol', title: 'x' })];
  assert.deepEqual(ids(items, 'assignee:me', { me: 'bob' }), ['a'], 'exactly bob, not bobby');
  assert.deepEqual(ids(items, 'assignee:bob', { me: 'bob' }), ['a'], 'the signed-in name is exact');
  assert.deepEqual(ids(items, 'assignee:bob'), ['a', 'b'], 'otherwise a substring');
  assert.deepEqual(ids(items, 'assignee:bob', { me: 'carol' }), ['a', 'b'], 'someone else is signed in: substring');
  assert.deepEqual(ids(items, 'title:me', { me: 'bob' }), ['a'], 'title:me is the word me');
  assert.deepEqual(ids(items, 'assignee:me'), [], 'nobody is signed in: the word me');
  assert.deepEqual(ids(items, 'author:Bob', { me: 'BOB' }), ['a']);
});

test('key: is exact, accepts the key inside a title, and number: and pr: are exact numbers', () => {
  const items = [
    mk('k1', { key: 'ABC-1', title: 'one' }),
    mk('k10', { key: 'ABC-10', title: 'ten' }),
    mk('p', { title: '[ABC-1] a pull request', number: 12 }),
    mk('q', { title: 'abc thing', key: 'ABC-2', number: 120 }),
  ];
  assert.deepEqual(ids(items, 'key:ABC-1'), ['k1', 'p']);
  assert.deepEqual(ids(items, 'key:abc-10'), ['k10']);
  assert.deepEqual(ids(items, 'key:abc'), [], 'a non-key value is exact, not a title word');
  assert.deepEqual(ids(items, 'number:12'), ['p']);
  assert.deepEqual(ids(items, 'pr:#12'), ['p']);
  assert.deepEqual(ids(items, 'pr:1'), []);
  assert.deepEqual(ids(items, 'number:120'), ['q']);
});

test('a field with several values (labels) matches when any one does', () => {
  const items = [mk('a', { labels: ['docs', 'ui'] }), mk('b', { labels: ['ui'] }), mk('c')];
  assert.deepEqual(ids(items, 'label:docs'), ['a']);
  assert.deepEqual(ids(items, 'label:ui'), ['a', 'b']);
  assert.deepEqual(ids(items, 'label:/^d/'), ['a']);
  assert.deepEqual(ids(items, 'labels:zzz'), []);
  assert.deepEqual(ids(items, '/^ui$/'), ['a', 'b'], 'a bare regex looks at every label');
  assert.deepEqual(ids(items, 'ui'), ['a', 'b']);
});

test('what a plain word and a regex look at: every field, the number as #12 and as 12', () => {
  const full = mk('f', { key: 'KEY-9', title: 'the title', status: 'Blocked now', person: 'dana', labels: ['lab1'], repo: 'acme/repo1', branch: 'br/anch', number: 77 });
  const text = hayOf(full);
  for (const part of ['key-9', 'the title', 'blocked now', 'dana', 'lab1', 'acme/repo1', 'br/anch', '#77', ' 77']) assert.ok(text.includes(part), part);
  assert.equal(hayOf(mk('n', { title: 'x' })).trim(), 'x', 'no number, no stray text');
  for (const q of ['KEY-9', '"the title"', 'blocked', 'dana', 'lab1', 'acme/repo1', 'br/anch', '#77', '77']) assert.deepEqual(ids([full, mk('o', { title: 'zzz' })], q), ['f'], q);
  for (const q of ['/^KEY-9$/', '/^the title$/', '/blocked/i', '/^dana$/', '/^lab1$/', '/repo1$/', '/^br\\//', '/^#77$/']) assert.deepEqual(ids([full, mk('o', { title: 'zzz' })], q), ['f'], q);
  assert.deepEqual(ids([full], '/^77$/'), [], 'the regex sees #77, not 77');
  assert.deepEqual(ids([mk('e', { title: 'x', labels: [] })], '/^$/'), [], 'an empty text is not a text');
});

// ----------------------------------------------------------------------------------------------------------- stemming

test('stem: ies, ing, ed, es and s, each with its length floor', () => {
  const cases: [string, string][] = [
    ['cities', 'city'], ['dies', 'die'], ['testing', 'test'], ['sing', 'sing'], ['string', 'str'], ['tested', 'test'], ['seed', 'seed'],
    ['boxes', 'box'], ['matches', 'match'], ['fixes', 'fix'], ['buses', 'bus'], ['sizes', 'size'], ['axes', 'ax'], ['yes', 'yes'],
    ['tests', 'test'], ['bus', 'bus'], ['class', 'class'], ['glass', 'glass'], ['it', 'it'], ['bash', 'bash'], ['dishes', 'dish'],
  ];
  for (const [w, want] of cases) assert.equal(stem(w), want, w);
});

test('synonyms: phrases longest first, whole words only, and the table can be replaced', () => {
  try {
    setSynonyms([['xx', 'a b', 'a b c', 'dd', 'be-ta']]);
    assert.deepEqual(normalise('a b c'), ['xx'], 'the longest phrase wins');
    assert.deepEqual(normalise('a b'), ['xx']);
    assert.deepEqual(normalise('be-ta'), ['xx']);
    assert.deepEqual(normalise('dd'), ['xx'], 'a single word');
    assert.deepEqual(normalise('ddz'), ['ddz'], 'but not inside a longer word');
    assert.deepEqual(normalise('the dd'), ['xx'], 'stop words go');
    assert.deepEqual(normalise('Hello, World! 12'), ['hello', 'world', '12']);
  } finally {
    setSynonyms(undefined);
  }
  assert.deepEqual(normalise('end-to-end integration tests'), ['e2e', 'e2e']);
  assert.deepEqual(normalise('PULL REQUEST'), ['pr']);
});

test('editDistanceAtMostOne', () => {
  assert.equal(editDistanceAtMostOne('abc', 'abc'), true);
  assert.equal(editDistanceAtMostOne('abc', 'abd'), true);
  assert.equal(editDistanceAtMostOne('abc', 'ab'), true);
  assert.equal(editDistanceAtMostOne('ab', 'abc'), true);
  assert.equal(editDistanceAtMostOne('abc', 'xbc'), true);
  assert.equal(editDistanceAtMostOne('abcde', 'abdce'), true);
  assert.equal(editDistanceAtMostOne('abcde', 'abdcf'), false, 'a swap and another change');
  assert.equal(editDistanceAtMostOne('abcd', 'abxy'), false);
  assert.equal(editDistanceAtMostOne('abc', 'a'), false);
  assert.equal(editDistanceAtMostOne('abcd', 'dabc'), false);
  assert.equal(editDistanceAtMostOne('ab', 'ba'), true);
  assert.equal(editDistanceAtMostOne('abc', 'bca'), false);
});

test('containment is the share of the first word trigrams the second has', () => {
  assert.equal(containment('abc', 'abc'), 1);
  assert.equal(containment('abc', 'xyz'), 0);
  assert.ok(near(containment('abcd', 'abcdef'), 4 / 5));
  assert.ok(near(containment('pagina', 'pagination'), 6 / 7));
  assert.ok(near(containment('pagin', 'pagination'), 5 / 6));
  assert.ok(near(containment('a', 'a'), 1));
  assert.ok(near(containment('ab', 'abz'), 2 / 3), '"  a", " ab", "ab " against "  a", " ab", "abz", "bz "');
});

// ------------------------------------------------------------------------------------------------------ the index

const BM_K1 = 1.4;
const BM_B = 0.6;
const bm25 = (f: number, len: number, avg: number): number => (f * (BM_K1 + 1)) / (f + BM_K1 * (1 - BM_B + (BM_B * len) / avg));

test('relevance is BM25 per term, scaled to the best item, averaged by idf (the constants are pinned)', () => {
  const items = [mk('A', { title: 'alpha beta' }), mk('B', { title: 'alpha' }), mk('C', { title: 'gamma gamma gamma delta' })];
  const idx = buildIndex(items);
  assert.equal(idx.n, 3);
  const avg = (6 + 3 + 12) / 3;
  const alpha = relevance(idx, ['alpha']);
  assert.ok(near(alpha.get(1)!, 1), 'the shorter item is the best');
  assert.ok(near(alpha.get(0)!, bm25(3, 6, avg) / bm25(3, 3, avg)));
  assert.equal(alpha.has(2), false);
  const both = relevance(idx, ['alpha', 'gamma']);
  const wAlpha = Math.log(1 + (3 - 2 + 0.5) / (2 + 0.5));
  const wGamma = Math.log(1 + (3 - 1 + 0.5) / (1 + 0.5));
  assert.ok(near(both.get(0)!, (wAlpha * (bm25(3, 6, avg) / bm25(3, 3, avg))) / (wAlpha + wGamma)));
  assert.ok(near(both.get(1)!, wAlpha / (wAlpha + wGamma)));
  assert.ok(near(both.get(2)!, wGamma / (wAlpha + wGamma)));
  const unseen = Math.log(1 + (3 + 0.5) / 0.5);
  const withUnknown = relevance(idx, ['alpha', 'zzzzzz']);
  assert.ok(near(withUnknown.get(1)!, wAlpha / (wAlpha + unseen)), 'a term nothing has drags every item down, by the most an idf can');
  assert.ok(near(relevance(idx, ['gamma']).get(2)!, 1));
  const everywhere = relevance(buildIndex([mk('x', { title: 'same' }), mk('y', { title: 'same' })]), ['same']);
  assert.ok(near(everywhere.get(0)!, 1) && near(everywhere.get(1)!, 1), 'a term in every item still scores (idf stays above zero)');
});

test('a rare term counts for more than a common one', () => {
  const items = [mk('R', { title: 'zebra' }), mk('C1', { title: 'apple' }), mk('C2', { title: 'apple' }), mk('C3', { title: 'apple' })];
  const rel = relevance(buildIndex(items), ['zebra', 'apple']);
  assert.ok(rel.get(0)! > rel.get(1)!, 'the item with the rare term outranks one with the common term');
  assert.ok(near(rel.get(1)!, rel.get(2)!));
});

test('fields weigh title 3, labels and components 2, everything else 1, and only 600 characters of the description', () => {
  const items = [
    mk('T', { title: 'needle' }),
    mk('L', { title: 'other', labels: ['needle'] }),
    mk('C', { title: 'other', components: ['needle'] }),
    mk('D', { title: 'other', description: 'a needle here' }),
    mk('S', { title: 'other', status: 'needle' }),
    mk('P', { title: 'other', person: 'needle' }),
    mk('R', { title: 'other', repo: 'needle' }),
    mk('B', { title: 'other', branch: 'needle' }),
    mk('K', { title: 'other', key: 'needle' }),
    mk('LONG', { title: 'other', description: `${'x '.repeat(310)}needle` }),
    mk('SHORT', { title: 'other', description: `${'x '.repeat(290)}needle` }),
  ];
  const rel = relevance(buildIndex(items), ['needle']);
  const r = (id: string) => rel.get(items.findIndex((i) => i.id === id)) ?? 0;
  for (const id of ['L', 'C', 'D', 'S', 'P', 'R', 'B', 'K', 'SHORT']) assert.ok(r(id) > 0, `${id} is indexed`);
  assert.equal(r('LONG'), 0, 'past 600 characters of the description it is not indexed');
  assert.ok(r('T') > r('L') && near(r('L'), r('C')) && r('C') > r('D'), 'title > labels = components > the rest');
  assert.ok(near(r('S'), r('P')) && near(r('P'), r('K')));
});

test('the index follows a list that grows and a table that changes', () => {
  const items: FilterItem[] = [mk('a', { title: 'alpha' })];
  assert.deepEqual(filterItems(items, 'alphx').related.map((r) => r.id), ['a']);
  items.push(mk('b', { title: 'bravo' }));
  assert.deepEqual(filterItems(items, 'bravp').related.map((r) => r.id), ['b'], 'a new item is found');
  try {
    setSynonyms([['unicorn', 'alpha']]);
    assert.deepEqual(filterItems(items, 'unicorn').related.map((r) => r.id), ['a']);
  } finally {
    setSynonyms(undefined);
  }
  assert.deepEqual(filterItems(items, 'unicorn').related, []);
});

test('which words the index lets a query word stand for: exact first, a typo from 5 letters, a long piece of a word', () => {
  const rel = (q: string, titles: string[]) => relevance(buildIndex(titles.map((t, i) => mk(`i${i}`, { title: t }))), [q]);
  assert.ok(rel('quirk', ['quark']).has(0), 'a five-letter typo');
  assert.ok(!rel('quir', ['quark']).has(0), 'not at four letters');
  assert.ok(!rel('quar', ['quark']).has(0), 'a four-letter word has no typo allowance even against a longer one');
  assert.ok(rel('pagina', ['pagination']).has(0), 'a piece of a word, six letters');
  assert.ok(!rel('pagin', ['pagination']).has(0), 'five letters is too short a piece');
  assert.ok(rel('paginat', ['pagination']).has(0));
  assert.ok(!rel('abc', ['abcd']).has(0), 'three letters never expand');
  const two = rel('colour', ['colour', 'colout']);
  assert.ok(near(two.get(0)!, 1) && two.get(1)! < 1 && two.get(1)! > 0, 'the exact word beats its typo');
  const eq = rel('quirk', ['quirk', 'quark']);
  assert.ok(eq.get(0)! > eq.get(1)!);
});

// ------------------------------------------------------------------------------------------------- two-stage filter

test('stage 2 only when asked for by nothing matching or the toggle; related items come in order of relevance', () => {
  const items = [
    mk('A', { title: 'test runner' }),
    mk('B', { title: 'qa harness' }),
    mk('C', { title: 'qa harness plus many other unrelated words around here' }),
    mk('D', { title: 'unrelated' }),
  ];
  const plain = filterItems(items, 'test');
  assert.deepEqual(plain.ids, ['A']);
  assert.deepEqual(plain.related, []);
  assert.deepEqual(plain.suggestions, []);
  const toggled = filterItems(items, 'test', { semantic: true });
  assert.deepEqual(toggled.ids, ['A']);
  assert.deepEqual(toggled.related.map((r) => r.id), ['B', 'C'], 'the shorter text ranks first');
  assert.ok(toggled.related[0]!.relevance > toggled.related[1]!.relevance);
  assert.deepEqual(toggled.shown, ['A', 'B', 'C']);
  assert.equal(toggled.mode, 'related');
  const internal = filterItems(items, 'tesx', { plainOnly: true } as never);
  assert.deepEqual([internal.related, internal.suggestions], [[], []], 'the internal check never suggests');
  assert.equal(filterItems(items, 'test').mode, 'exact');
  assert.equal(filterItems(items, '').mode, 'all');
  assert.equal(filterItems(items, '/(/').mode, 'all');
  assert.deepEqual(filterItems(items, 'xyzzyx', { semantic: true }).related, []);
});

test('only a pure key gets key suggestions; any other kind of query gets none', () => {
  const items = [mk('A', { key: 'ABC-101', title: 'one' }), mk('B', { key: 'ABC-102', title: 'two' })];
  assert.deepEqual(filterItems(items, 'ABC-109').suggestions.map((s) => s.query).sort(), ['ABC-101', 'ABC-102']);
  assert.deepEqual(filterItems(items, 'ABC-101').suggestions, []);
  assert.deepEqual(filterItems(items, 'ABC-109 && one').suggestions, []);
  assert.deepEqual(filterItems(items, '/zzz/').suggestions, []);
  assert.deepEqual(filterItems(items, 'status:zzz').suggestions, []);
  assert.deepEqual(filterItems(items, '!ABC-109').suggestions, []);
  assert.deepEqual(filterItems(items, 'ABC-109').related, [], 'a key is never a semantic query');
});

test('did you mean: key typos in every shape, existing keys left alone, case kept as typed in the rest', () => {
  const items = [mk('A', { key: 'ABC-101', title: 'one' }), mk('B', { key: 'XYZ-7', title: 'two' })];
  const sug = (q: string) => filterItems(items, q).suggestions.map((s) => s.query);
  assert.deepEqual(sug('ABC-1O1'), ['ABC-101'], 'a letter O for a zero');
  assert.deepEqual(sug('ABC-1o1'), ['ABC-101'], 'a lower-case o');
  assert.deepEqual(sug('ABC-I01'), ['ABC-101'], 'a capital I for a one');
  assert.deepEqual(sug('ABC-l01'), ['ABC-101'], 'a lower-case L for a one');
  assert.deepEqual(sug('abc-1o1'), ['ABC-101'], 'in lower case');
  assert.deepEqual(sug('ABC-110'), ['ABC-101'], 'two digits swapped');
  assert.deepEqual(sug('ABC-10'), ['ABC-101'], 'a digit missing');
  assert.deepEqual(sug('ABC-1011'), ['ABC-101'], 'a digit too many');
  assert.deepEqual(sug('XYZ-8'), ['XYZ-7'], 'one digit wrong');
  assert.deepEqual(sug('ABC-1O1 zzz'), [], 'a correction that still finds nothing is not offered');
  const first = filterItems(items, 'ABC-1O1').suggestions[0]!;
  assert.equal(first.why, 'ABC-1O1 looks like the key ABC-101');
});

test('did you mean: a typo, a synonym the list uses, and several words at once', () => {
  const items = [
    mk('A', { title: 'Fix pagination in the pull request list' }),
    mk('B', { title: 'Add end-to-end tests for the board', labels: ['quality'] }),
    mk('C', { title: 'Rotate certificate', status: 'Blocked', person: 'dana-dev' }),
  ];
  const sug = (q: string) => filterItems(items, q).suggestions;
  assert.deepEqual(sug('paginaton').map((s) => s.query), ['pagination']);
  assert.equal(sug('paginaton')[0]!.why, 'paginaton looks like pagination');
  assert.deepEqual(sug('qualty').map((s) => s.query), ['quality'], 'labels are in the vocabulary');
  assert.deepEqual(sug('blockd').map((s) => s.query), ['blocked'], 'so is the status');
  assert.deepEqual(sug('danaa-dev').map((s) => s.query), ['dana-dev'], 'and the people');
  assert.deepEqual(sug('certficate rotate').map((s) => s.query), ['certificate rotate'], 'one word fixed, one fine');
  const syn = sug('e2e');
  assert.deepEqual(syn.map((s) => s.query), ['end-to-end']);
  assert.equal(syn[0]!.why, 'e2e can also be written end-to-end');
  assert.deepEqual(sug('pr').map((s) => s.query), ['pull request'], 'pr can be written pull request, which the list uses');
  const both = sug('paginaton certficate');
  assert.deepEqual(both.map((s) => s.query), [], 'no single item has both, so no correction finds anything');
  const many = filterItems([...items, mk('D', { title: 'pagination certificate' })], 'paginaton certficate').suggestions.map((s) => s.query);
  assert.ok(many.includes('pagination certificate'), 'both words corrected together');
  assert.deepEqual(sug('pag'), [], 'a three-letter word is part of a longer one: fine as it is');
  assert.deepEqual(sug('paginat'), [], 'a prefix is already an exact hit');
});

test('did you mean: at most five suggestions, never the query itself, never twice', () => {
  const keys = ['ABC-100', 'ABC-101', 'ABC-102', 'ABC-103', 'ABC-104', 'ABC-105', 'ABC-106', 'ABC-107'];
  const items = keys.map((k) => mk(k, { key: k, title: k }));
  const sug = filterItems(items, 'ABC-10x').suggestions.map((s) => s.query);
  assert.equal(sug.length, 5);
  assert.equal(new Set(sug).size, 5);
  assert.ok(!sug.includes('ABC-10x'));
  const same = filterItems([mk('A', { key: 'ABC-101' })], 'ABC-1O1').suggestions;
  assert.equal(same.length, 1);
});

test('did you mean looks at titles, labels, statuses and people of three letters or more', () => {
  const items = [mk('A', { title: 'ab qq', labels: ['xy'], status: 'zz', person: 'pq' })];
  const typos = (q: string) => filterItems(items, q).suggestions.length;
  assert.equal(typos('abcde'), 0);
  const items2 = [mk('A', { title: 'abc qwerty' })];
  assert.deepEqual(filterItems(items2, 'qwertx').suggestions.map((s) => s.query), ['qwerty']);
  assert.deepEqual(filterItems([mk('A', { title: 'qw' })], 'qwx').suggestions, []);
});

// ---------------------------------------------------------------------------------------------------------- adapters

test('the pull request and ticket adapters', () => {
  assert.deepEqual(prFilterItem({ repo: 'a/b', number: 3, title: 't', author: 'bob', headRef: 'br' }), { id: 'a/b#3', title: 't', status: 'open', person: 'bob', labels: [], repo: 'a/b', branch: 'br', number: 3 });
  assert.equal(prFilterItem({ repo: 'a/b', number: 3, title: 't', author: 'bob', headRef: 'br', draft: true, review: 'approved', ci: 'passing' }).status, 'draft approved ci passing');
  assert.equal(prFilterItem({ repo: 'a/b', number: 3, title: 't', author: 'bob', headRef: 'br', review: 'none', ci: '' }).status, 'open none');
  assert.deepEqual(prFilterItem({ repo: 'a/b', number: 3, title: 't', author: 'bob', headRef: 'br', labels: ['l'] }).labels, ['l']);
  assert.deepEqual(ticketFilterItem({ key: 'K-1', summary: 's', status: 'To Do', assignee: null }), { id: 'K-1', key: 'K-1', title: 's', status: 'To Do', person: 'unassigned', labels: [] });
  const full = ticketFilterItem({ key: 'K-1', summary: 's', status: 'To Do', assignee: 'amy', labels: ['x'], components: ['c'], description: 'd' });
  assert.deepEqual([full.person, full.labels, full.components, full.description], ['amy', ['x'], ['c'], 'd']);
  assert.equal('components' in ticketFilterItem({ key: 'K-1', summary: 's', status: 'x', assignee: null }), false);
  assert.equal('description' in ticketFilterItem({ key: 'K-1', summary: 's', status: 'x', assignee: null }), false);
});
