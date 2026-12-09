// Storage format <-> Markdown. Synthetic pages only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdownToStorage, storageToMarkdown, storageToText } from './converters.js';

test('headings, paragraphs, emphasis, links and entities', () => {
  const md = storageToMarkdown('<h1>Title</h1><p>Some <strong>bold</strong>, <em>italic</em> and <code>code</code> &amp; a <a href="https://x.example.test/a">link</a>.</p>');
  assert.equal(md, '# Title\n\nSome **bold**, _italic_ and `code` & a [link](https://x.example.test/a).\n');
});

test('nested lists and ordered lists', () => {
  const md = storageToMarkdown('<ul><li>One<ul><li>Inner</li></ul></li><li>Two</li></ul><ol><li>First</li><li>Second</li></ol>');
  assert.equal(md, '- One\n  - Inner\n- Two\n\n1. First\n2. Second\n');
});

test('a table becomes a Markdown table with a header rule', () => {
  const md = storageToMarkdown('<table><tbody><tr><th>Name</th><th>Role</th></tr><tr><td>Ann</td><td>a|b</td></tr></tbody></table>');
  assert.equal(md, '| Name | Role |\n| --- | --- |\n| Ann | a\\|b |\n');
});

test('code macro with CDATA keeps the code and the language; layout macros vanish', () => {
  const md = storageToMarkdown('<ac:structured-macro ac:name="toc" /><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">ts</ac:parameter><ac:plain-text-body><![CDATA[const a = 1 < 2;\nf();]]></ac:plain-text-body></ac:structured-macro>');
  assert.equal(md, '```ts\nconst a = 1 < 2;\nf();\n```\n');
});

test('info and warning panels become labelled quotes', () => {
  const md = storageToMarkdown('<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Careful here.</p></ac:rich-text-body></ac:structured-macro>');
  assert.equal(md, '> **Info:** Careful here.\n');
});

test('page links, attachment images and task lists', () => {
  const md = storageToMarkdown(
    '<p>See <ac:link><ri:page ri:content-title="Design Notes" /></ac:link>.</p><ac:image><ri:attachment ri:filename="a.png" /></ac:image><ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Done it</ac:task-body></ac:task><ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Todo</ac:task-body></ac:task></ac:task-list>',
  );
  assert.equal(md, 'See [Design Notes].\n\n![a.png](attachment:a.png)\n\n- [x] Done it\n- [ ] Todo\n');
});

test('plain text drops every marker', () => {
  const t = storageToText('<h2>Head</h2><p>A <strong>b</strong> <a href="https://x.example.test">c</a></p><ul><li>x</li></ul>');
  assert.equal(t, 'Head\n\nA b c\n\n- x\n');
});

test('malformed storage never throws', () => {
  assert.doesNotThrow(() => storageToMarkdown('<p>open <strong>never closed<ul><li>x</p></div>'));
  assert.equal(storageToMarkdown(''), '\n');
});

test('Markdown to storage: blocks', () => {
  const s = markdownToStorage('# Head\n\nText with **bold** and `c<d>` and [l](https://x.example.test).\n\n- a\n  - b\n- c\n\n1. one\n2. two\n\n> quote\n\n---\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```js\nlet x = "]]>";\n```');
  assert.match(s, /^<h1>Head<\/h1><p>Text with <strong>bold<\/strong> and <code>c&lt;d&gt;<\/code> and <a href="https:\/\/x\.example\.test">l<\/a>\.<\/p>/);
  assert.match(s, /<ul><li>a<ul><li>b<\/li><\/ul><\/li><li>c<\/li><\/ul>/);
  assert.match(s, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(s, /<blockquote><p>quote<\/p><\/blockquote><hr \/>/);
  assert.match(s, /<table><tbody><tr><th>A<\/th><th>B<\/th><\/tr><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody><\/table>/);
  assert.match(s, /<ac:parameter ac:name="language">js<\/ac:parameter><ac:plain-text-body><!\[CDATA\[let x = "\]\]\]\]><!\[CDATA\[>";\]\]>/);
});

test('Markdown to storage: raw HTML and script links are neutralised', () => {
  const s = markdownToStorage('<script>alert(1)</script> [x](javascript:alert(1))');
  assert.doesNotMatch(s, /<script>/);
  assert.doesNotMatch(s, /javascript:/);
  assert.match(s, /&lt;script&gt;/);
});

test('round trip: Markdown -> storage -> Markdown keeps the content', () => {
  const md = '# Plan\n\nWe **must** ship [docs](https://x.example.test/d).\n\n- one\n- two\n\n```py\nprint(1)\n```\n';
  assert.equal(storageToMarkdown(markdownToStorage(md)), md);
});
