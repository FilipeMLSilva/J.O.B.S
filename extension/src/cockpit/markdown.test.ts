// The plan in its approval card is formatted, not raw Markdown, and its text can never inject markup.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from './markdown.js';

test('headings, nested lists, inline code and bold, tables and code blocks are drawn; the plan\'s "#" is a section, not a page title', () => {
  const html = renderMarkdown(
    '# Plan\n## Approach\n1. Find the cause. Check for:\n   - a `fetch` without **no-store**;\n   - a client cache.\n2. Fix it.\n\n| Criterion | Covered by |\n|---|---|\n| ACC-1 | step 2 |\n\n```ts\nconst a = 1 < 2;\n```',
  );
  assert.match(html, /^<h3>Plan<\/h3><h4>Approach<\/h4>/);
  assert.match(html, /<ol><li>Find the cause\. Check for:<ul><li>a <code>fetch<\/code> without <b>no-store<\/b>;<\/li><li>a client cache\.<\/li><\/ul><\/li><li>Fix it\.<\/li><\/ol>/);
  assert.match(html, /<table><thead><tr><th>Criterion<\/th><th>Covered by<\/th><\/tr><\/thead><tbody><tr><td>ACC-1<\/td><td>step 2<\/td><\/tr><\/tbody><\/table>/);
  assert.match(html, /<pre><code>const a = 1 &lt; 2;<\/code><\/pre>/);
});

test('the text is escaped before any tag: HTML in a plan stays text, in prose, code and tables alike', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> and `<script>` and **<b>x</b>**\n\n| <a href=x> | y |\n|---|---|\n| z | w |');
  assert.ok(!/<img|<script|<a /.test(html), html);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<code>&lt;script&gt;<\/code>/);
});
