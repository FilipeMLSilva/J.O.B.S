// A small Markdown renderer for text J.O.B.S shows in the cockpit (the plan
// in its approval card). Escape first, then structure: every character of the input is escaped before any tag is added, so the text can never
// inject markup. Headings, bullet and numbered lists (nested by indentation), fenced code, pipe tables, paragraphs, and inline code, bold and
// italics. Anything else stays text. vscode-free.

import { wikiToMarkdown } from '../jira/wikiToMarkdown.js';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Inline marks on already escaped text: `code` first (its content is left alone), then **bold** and *italics* / _italics_. */
/** One line's inline marks (code, bold, links) as HTML, escaped, for text that is not a whole document. */
export const renderInline = (raw: string): string => inline(raw);

function inline(raw: string): string {
  const parts = raw.split(/(`[^`]+`)/g);
  return parts
    .map((p) => {
      if (/^`[^`]+`$/.test(p)) return `<code>${esc(p.slice(1, -1))}</code>`;
      return esc(p)
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?=[^*\w]|$)/g, '$1<i>$2</i>')
        .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?=[^_\w]|$)/g, '$1<i>$2</i>');
    })
    .join('');
}

interface ListItem {
  depth: number;
  ordered: boolean;
  text: string;
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function renderList(items: ListItem[]): string {
  let html = '';
  const stack: { depth: number; tag: 'ul' | 'ol' }[] = [];
  for (const it of items) {
    const tag = it.ordered ? 'ol' : 'ul';
    while (stack.length && stack[stack.length - 1]!.depth > it.depth) html += `</li></${stack.pop()!.tag}>`;
    const top = stack[stack.length - 1];
    if (!top || top.depth < it.depth) {
      html += `<${tag}>`;
      stack.push({ depth: it.depth, tag });
    } else if (top.tag !== tag) {
      html += `</li></${stack.pop()!.tag}><${tag}>`;
      stack.push({ depth: it.depth, tag });
    } else html += '</li>';
    html += `<li>${inline(it.text)}`;
  }
  while (stack.length) html += `</li></${stack.pop()!.tag}>`;
  return html;
}

const cells = (row: string): string[] => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

export function renderMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let para: string[] = [];
  const flush = (): void => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      i++;
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const level = Math.min(6, h[1]!.length + 2); // the card has its own title: a plan's "#" reads as a section, not a page title
      out.push(`<h${level}>${inline(h[2]!)}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]!)) {
      flush();
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (LIST_RE.test(line)) {
      flush();
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = LIST_RE.exec(lines[i]!);
        if (m) {
          items.push({ depth: Math.floor(m[1]!.replace(/\t/g, '  ').length / 2), ordered: /\d/.test(m[2]!), text: m[3]! });
          i++;
        } else if (lines[i]!.trim() && /^\s{2,}/.test(lines[i]!) && items.length) {
          items[items.length - 1]!.text += ` ${lines[i++]!.trim()}`; // a wrapped continuation of the item above
        } else break;
      }
      out.push(renderList(items));
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push('<hr>');
      i++;
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line.trim());
    i++;
  }
  flush();
  return out.join('');
}

/** Jira wiki markup, by its tell-tale signs (`h2.`, `{code}`, `||` table heads, `[text|url]`); else the text is read as Markdown. */
export function looksLikeWiki(text: string): boolean {
  // Also Jira's own separators (`{*}bold{*}`, `{{{}name{}}}`) and `{{monospace}}`, which no Markdown writes.
  return /^h[1-6]\.\s/m.test(text) || /\{(code|noformat|quote|panel)[:}]/.test(text) || /^\|\|/m.test(text) || /\[[^\]|\n]+\|[a-z]+:\/\/[^\]\n]+\]/i.test(text) || /\{\}|\{[*_]\}|\{\{[^{}\n]+\}\}/.test(text);
}

/** A ticket's text as it reads in Jira (headings, lists, bold, code, tables), from Markdown or Jira wiki: never raw "**Why**" or "## Goal". */
export function renderTicketText(text: string): string {
  return renderMarkdown(looksLikeWiki(text) ? wikiToMarkdown(text) : text.replace(/\n{3,}/g, '\n\n'));
}
