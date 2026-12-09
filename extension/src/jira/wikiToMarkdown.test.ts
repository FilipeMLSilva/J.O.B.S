// The wiki to Markdown reader. The expectations are the upstream jira-cli test cases (pkg/md/jirawiki/parser_test.go, MIT), so a
// difference from jira-cli shows here.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wikiToMarkdown } from './wikiToMarkdown.js';

const cases: [name: string, input: string, expected: string][] = [
  ['h1', 'h1. Heading 1', '# Heading 1\n'],
  ['h6', 'h6. Heading 6', '###### Heading 6\n'],
  ['all headings', 'h1. Heading 1\nh2. Heading 2\nh3. Heading 3', '# Heading 1\n## Heading 2\n### Heading 3\n'],
  ['empty heading', 'h3.', '###\n'],
  ['bold', '*bold*', '**bold**\n\n'],
  ['bold, italic and strikethrough', 'Line with *bold*, _italic_ and -strikethrough- text. And _italics with *bold* text in it_.', 'Line with **bold**, _italic_ and -strikethrough- text. And _italics with **bold** text in it_.\n'],
  ['partially closed bold', '*bold', '**bold**\n'],
  ['partially closed bold in a sentence', 'Line with *bold and _italic_ text.', 'Line with **bold and _italic_ text.**\n'],
  // A deliberate change from upstream: `{{monospace}}` is inline code.
  ['braces and semicolon as is', 'Line with semicolon inside curly braces {{MySQL::Conn()}}.', 'Line with semicolon inside curly braces `MySQL::Conn()`.'],
  ['unordered list', '* Item 1\n * Item 2\n ** Subitem 1\n ** Subitem 2\n *** Subitem 2 item 1\n * Item 3\n * Item 4', '- Item 1\n- Item 2\n\t- Subitem 1\n\t- Subitem 2\n\t\t- Subitem 2 item 1\n- Item 3\n- Item 4\n'],
  ['ordered list', '# Ordered list item 1\n ## Ordered list subitem 1\n ## Ordered list subitem 2\n ### Ordered list subitem 2 item 1', '- Ordered list item 1\n\t- Ordered list subitem 1\n\t- Ordered list subitem 2\n\t\t- Ordered list subitem 2 item 1\n'],
  ['empty sublist', '* Item 1\n** Subitem 1\n**', '- Item 1\n\t- Subitem 1\n\t-\n'],
  ['link with title', '[title|https://ankit.pl]', '[title](https://ankit.pl)\n'],
  ['link without title', '[https://ankit.pl]', '[](https://ankit.pl)\n'],
  ['link in a sentence', 'A text with [a link|https://ankit.pl] in between.', 'A text with [a link](https://ankit.pl) in between.\n'],
  ['invalid link', 'This is a [Link|https://ankit.pl, and some texts.', 'This is a [Link|https://ankit.pl, and some texts.'],
  ['empty link', 'This link is empty []', 'This link is empty []()\n'],
  ['blockquote', '{quote}Blockquote\n{quote}', '\n> Blockquote\n\n'],
  ['one line blockquote', '{quote}Blockquote {without} ending new line{quote}', '\n> Blockquote {without} ending new line\n'],
  ['inline blockquote', 'bq. Inline blockquote', '\n> Inline blockquote\n'],
  ['empty inline blockquote', 'bq.', '\n>\n'],
  ['panel', '{panel}\nThis is a panel description.\nAnd, a new line.\n{panel}\n', '\n---\nThis is a panel description.\nAnd, a new line.\n---\n'],
  ['panel with attributes', '{panel:title=Panel Title|bgColor=#fff}\nPanel description.\n{panel}\n', '\n---\n**Panel Title**\n\nPanel description.\n---\n'],
  ['panel with alternate syntax', '{panel:Panel Title}\nPanel description.\n{panel}\n', '\n---\n**Panel Title**\n\nPanel description.\n---\n'],
  ['preformatted block', '{noformat}\nThis text *should* be displayed as is.\n{noformat}', '\n```\nThis text *should* be displayed as is.\n```\n'],
  ['code block', '{code}\n<html>HTML</html>\n{code}', '\n```\n<html>HTML</html>\n```\n'],
  ['code block with language', '{code:go}\npackage main\n\nfunc main() {}\n{code}', '\n```go\npackage main\n\nfunc main() {}\n```\n'],
  ['code block with language in title', '{code:title=hello.go}\npackage main\n{code}', '\n```go\npackage main\n```\n'],
  ['several preformatted blocks (upstream #221, once an out-of-memory bug)', '{noformat}\n1\n2\n{noformat}\n{noformat}\n7\n{noformat}', '\n```\n1\n2\n```\n\n```\n7\n```\n'],
  ['back to back code blocks do not loop', '{code:go}\nmain\n{code}\n{code}\nfn main() {}\n{code}', '\n```go\nmain\n```\n\n```\nfn main() {}\n```\n'],
  ['code blocks inside a list', '1. Ordered list item A\n{code:go}\nfunc main() {\n}{code}\n\n2. Ordered list item B\n{code:go}\n// no code\n{code}', '1. Ordered list item A\n\n```go\nfunc main() {\n}\n```\n\n2. Ordered list item B\n\n```go\n// no code\n```\n'],
  ['valid table', '||heading 1||heading 2||heading 3||\n|col A1|col A2|col A3|\n|col B1|col B2|col B3|', '|heading 1|heading 2|heading 3|\n|---|---|---|\n|col A1|col A2|col A3|\n|col B1|col B2|col B3|\n'],
  ['table with no rows', '||heading 1||heading 2||heading 3||', '|heading 1|heading 2|heading 3|\n|---|---|---|\n'],
  ['greek with bold', 'Λέξη με *bold* κείμενο.', 'Λέξη με **bold** κείμενο.\n'],
  ['cjk with bold', 'これは *bold* です。', 'これは **bold** です。\n'],
  ['emoji with bold', 'Status 🚀 *done* ✅', 'Status 🚀 **done** ✅\n'],
];

for (const [name, input, expected] of cases) {
  test(`wiki to Markdown: ${name}`, () => {
    assert.equal(wikiToMarkdown(input), expected);
  });
}

test('wiki to Markdown: plain lines keep their line breaks, also the second-to-last one (upstream joined it to the next line)', () => {
  assert.equal(wikiToMarkdown('Intro.\n\nAcceptance Criteria\n- one\n- two'), 'Intro.\n\nAcceptance Criteria\n- one\n- two');
  assert.equal(wikiToMarkdown('a\nb\nc'), 'a\nb\nc');
  assert.equal(wikiToMarkdown('h2. Heading\n\n* x\n* y\n\nend'), '## Heading\n\n- x\n- y\n\nend');
});

test('wiki to Markdown: empty stays empty, and a stray code fence on the last line terminates (upstream could loop)', () => {
  assert.equal(wikiToMarkdown(''), '');
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  const out = wikiToMarkdown(`${lines}\n{code}`);
  assert.ok(out.startsWith('line 0'));
  assert.ok(out.length < 400, 'finishes without repeating lines');
});

test('wiki to Markdown: a CRLF text reads like an LF one', () => {
  assert.equal(wikiToMarkdown('h2. A\r\n* one\r\n* two'), wikiToMarkdown('h2. A\n* one\n* two'));
});

test('Jira\'s empty {} separators go and {{monospace}} is inline code (its * is no bold); a code block keeps its braces', () => {
  const wiki = '* {*}New repository/service{*}: clone ({{{}acme-rent-a-bike{}}}) into {{acme-bikeshare}}.\n* {*}Config{*}: in place of the {{DB_TOMP_*}} variables.\n{code}\nconst a = {};\n{code}';
  const md = wikiToMarkdown(wiki);
  assert.match(md, /- \*\*New repository\/service\*\*: clone \(`acme-rent-a-bike`\) into `acme-bikeshare`\./);
  assert.match(md, /- \*\*Config\*\*: in place of the `DB_TOMP_\*` variables\./);
  assert.match(md, /```\nconst a = \{\};\n```/);
  assert.doesNotMatch(md.split('```')[0]!, /\{\}|\{\*\*\}/);
});

test('A description with only Jira separators and monospace is read as wiki, so the page shows bold and code, never braces', async () => {
  const { looksLikeWiki, renderTicketText } = await import('../cockpit/markdown.js');
  const text = '*Requirements:*\n* {*}Config{*}: add {{{}acme-bikeshare{}}}\'s env vars';
  assert.equal(looksLikeWiki(text), true);
  assert.equal(looksLikeWiki('A plain **Markdown** note with `code`.'), false);
  const html = renderTicketText(text);
  assert.match(html, /<b>Config<\/b>/);
  assert.match(html, /<code>acme-bikeshare<\/code>/);
  assert.doesNotMatch(html, /\{\}/);
});
