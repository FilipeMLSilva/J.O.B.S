// Markdown to Jira wiki: what J.O.B.S writes. The tags and escaping are those of jira-cli's renderer (blackfriday-confluence).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inlineToWiki, markdownToWiki } from './markdownToWiki.js';
import { wikiToMarkdown } from './wikiToMarkdown.js';

test('headings h1 to h6', () => {
  assert.equal(markdownToWiki('# One\n\n### Three\n\n###### Six'), 'h1. One\n\nh3. Three\n\nh6. Six');
});

test('bold, italic, strikethrough and code', () => {
  assert.equal(inlineToWiki('a **b** and __c__ and *d* and _e_ and ~~f~~'), 'a *b* and *c* and _d_ and _e_ and \\-f\\-'.replace('\\-f\\-', '-f-'));
  assert.equal(inlineToWiki('use `npm test` now'), 'use {{npm test}} now');
});

test('plain text is escaped the way jira-cli does it, so no stray markup appears', () => {
  assert.equal(inlineToWiki('a_b and a * b and (note) and [x]'), 'a\\_b and a \\* b and \\(note\\) and \\[x\\]');
  assert.equal(inlineToWiki('well-known'), 'well\\-known');
});

test('a macro brace is left alone, a bare URL is not escaped (an escaped URL stops being a link)', () => {
  assert.equal(inlineToWiki('{color:red}x{color}'), '{color:red}x{color}');
  assert.equal(inlineToWiki('see https://ghe.example.test/org/some-repo_x/pull/5.'), 'see https://ghe.example.test/org/some-repo_x/pull/5.');
});

test('links and images', () => {
  assert.equal(inlineToWiki('[the PR](https://ghe.example.test/a/b/pull/5)'), '[the PR|https://ghe.example.test/a/b/pull/5]');
  assert.equal(inlineToWiki('![shot](https://x.example.test/a.png)'), '!https://x.example.test/a.png!');
});

test('fenced code, with and without a language', () => {
  assert.equal(markdownToWiki('```ts\nconst a = 1;\n```'), '{code:ts}\nconst a = 1;\n{code}');
  assert.equal(markdownToWiki('before\n\n```\nx\n```\n\nafter'), 'before\n\n{code}\nx\n{code}\n\nafter');
});

test('lists nest by indentation, bullets as * and numbers as #', () => {
  assert.equal(markdownToWiki('- one\n  - two\n    - three\n- four'), '* one\n** two\n*** three\n* four');
  assert.equal(markdownToWiki('1. a\n2. b\n   1. c'), '# a\n# b\n## c');
  assert.equal(markdownToWiki('- a\n  1. b'), '* a\n*# b');
});

test('task items: a ticked one gets the tick, an open one is plain text', () => {
  assert.equal(markdownToWiki('- [x] done thing\n- [ ] open thing'), '* (/) done thing\n* open thing');
});

test('quote, rule and table', () => {
  assert.equal(markdownToWiki('> quoted\n> text'), '{quote}\nquoted\ntext\n{quote}');
  assert.equal(markdownToWiki('a\n\n---\n\nb'), 'a\n\n----\n\nb');
  assert.equal(markdownToWiki('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |'), '||a||b||\n|1|2|\n|3|4|');
});

test('paragraphs keep a blank line between them; empty stays empty; CRLF is read like LF', () => {
  assert.equal(markdownToWiki('one\n\ntwo'), 'one\n\ntwo');
  assert.equal(markdownToWiki(''), '');
  assert.equal(markdownToWiki('# T\r\n\r\ntext'), markdownToWiki('# T\n\ntext'));
});

test('a story round-trips: Markdown to wiki to Markdown keeps its headings, bullets and bold', () => {
  const md = '## Acceptance Criteria\n\n- the **button** is blue\n- the page loads\n\nDone.';
  const back = wikiToMarkdown(markdownToWiki(md));
  assert.match(back, /## Acceptance Criteria/);
  assert.match(back, /- the \*\*button\*\* is blue/);
  assert.match(back, /- the page loads/);
});
