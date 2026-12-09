// Markdown to Jira wiki markup, for everything J.O.B.S writes to Jira (REST v2 takes wiki, not Markdown). Pure.
// jira-cli does this with blackfriday + kentaro-m/blackfriday-confluence (MIT, Copyright (c) 2018 Kentaro Matsushita), which is a Go
// library and not ours to ship, so this is a TypeScript port of that RENDERER's output: the same tags (`h1.`, `*bold*`, `_italic_`,
// `-strike-`, `{{code}}`, `{code}`, `[text|url]`, `!image!`, `*`/`#` lists nested by repeating, `||head||` tables, `{quote}`, `----`) and the
// same escaping of `* _ - + ^ ~ ! [ ] ( )` in plain text (a `{` is left alone so a person can write a macro). Added over upstream: bare
// URLs are not escaped (an escaped URL stops being a link), and the language goes in `{code:java}`, the form Jira reads.
// See THIRD-PARTY-NOTICES.

const ESCAPE = /[*_\-+^~![\]()]/g;
const esc = (text: string): string => text.replace(ESCAPE, (c) => `\\${c}`);

const URL_RE = /^https?:\/\/[^\s<>()[\]]+/i;

/** Inline Markdown as wiki. */
export function inlineToWiki(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const rest = src.slice(i);
    const c = src[i]!;
    // A backslash escape: the next character is literal text.
    if (c === '\\' && i + 1 < n && /[\\`*_{}[\]()#+\-.!~|>]/.test(src[i + 1]!)) {
      out += esc(src[i + 1]!);
      i += 2;
      continue;
    }
    // Code span.
    if (c === '`') {
      const m = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest);
      if (m) {
        out += `{{${esc(m[2]!.trim())}}}`;
        i += m[0].length;
        continue;
      }
    }
    // Image, then link.
    const img = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
    if (img) {
      out += `!${img[2]}!`;
      i += img[0].length;
      continue;
    }
    const link = /^\[((?:[^\]\\]|\\.)*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
    if (link) {
      out += `[${inlineToWiki(link[1]!)}|${link[2]}]`;
      i += link[0].length;
      continue;
    }
    // A bare URL stays whole.
    if ((c === 'h' || c === 'H') && (i === 0 || /[\s(]/.test(src[i - 1]!))) {
      const u = URL_RE.exec(rest);
      if (u) {
        const url = u[0].replace(/[.,;:!?]+$/, '');
        out += url;
        i += url.length;
        continue;
      }
    }
    // Strong, emphasis, strikethrough.
    const strong = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/.exec(rest);
    if (strong && (strong[1] === '**' || boundaryBefore(src, i))) {
      out += `*${inlineToWiki(strong[2]!)}*`;
      i += strong[0].length;
      continue;
    }
    const em = /^(\*|_)(?=\S)((?:[^*_\\]|\\.)*?\S)\1/.exec(rest);
    if (em && (em[1] === '*' || (boundaryBefore(src, i) && boundaryAfter(src, i + em[0].length)))) {
      out += `_${inlineToWiki(em[2]!)}_`;
      i += em[0].length;
      continue;
    }
    const del = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest);
    if (del) {
      out += `-${inlineToWiki(del[1]!)}-`;
      i += del[0].length;
      continue;
    }
    // A hard break (two spaces before a newline) is just the newline.
    if (c === ' ' && /^ {2,}\n/.test(rest)) {
      i += rest.indexOf('\n');
      continue;
    }
    out += c === '{' ? c : esc(c);
    i += 1;
  }
  return out;
}

const boundaryBefore = (s: string, i: number): boolean => i === 0 || !/[A-Za-z0-9]/.test(s[i - 1]!);
const boundaryAfter = (s: string, i: number): boolean => i >= s.length || !/[A-Za-z0-9]/.test(s[i]!);

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)?[^`]*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET_RE = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED_RE = /^(\s*)\d+[.)]\s+(.*)$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function indentWidth(ws: string): number {
  return ws.replace(/\t/g, '    ').length;
}

function tableCells(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/** Markdown (CommonMark, plus tables and strikethrough) as Jira wiki markup. Empty in, empty out. */
export function markdownToWiki(md: string): string {
  if (!md) return md;
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let para: string[] = [];
  const flush = (): void => {
    if (para.length > 0) {
      out.push(para.map((l) => inlineToWiki(l.replace(/\s+$/, ''))).join('\n'), '');
      para = [];
    }
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      flush();
      i++;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence && (line.trim().startsWith('```') || line.trim().startsWith('~~~'))) {
      flush();
      const mark = fence[1]!;
      const lang = (fence[2] ?? '').trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(mark[0]!.repeat(mark.length))) body.push(lines[i++]!);
      i++; // the closing fence
      out.push(lang ? `{code:${lang}}` : '{code}', ...body, '{code}', '');
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      out.push(`h${heading[1]!.length}. ${inlineToWiki(heading[2]!)}`, '');
      i++;
      continue;
    }
    if (HR_RE.test(line) && para.length === 0) {
      out.push('----', '');
      i++;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) body.push(QUOTE_RE.exec(lines[i++]!)![1]!);
      out.push('{quote}', markdownToWiki(body.join('\n')).replace(/\n+$/, ''), '{quote}', '');
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      flush();
      out.push(`||${tableCells(line).map(inlineToWiki).join('||')}||`);
      i += 2;
      while (i < lines.length && lines[i]!.trim() !== '' && lines[i]!.includes('|')) out.push(`|${tableCells(lines[i++]!).map(inlineToWiki).join('|')}|`);
      out.push('');
      continue;
    }
    if (BULLET_RE.test(line) || ORDERED_RE.test(line)) {
      flush();
      // Nest by indentation: a deeper indent than the previous item is one level deeper, a shallower one pops back.
      const stack: { indent: number; mark: string }[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const b = BULLET_RE.exec(l);
        const o = b ? undefined : ORDERED_RE.exec(l);
        if (!b && !o) {
          // A continuation line (indented text under an item) joins the item above it.
          if (l.trim() !== '' && /^\s+\S/.test(l) && out.length > 0 && stack.length > 0 && !HEADING_RE.test(l)) {
            out[out.length - 1] += `\n${inlineToWiki(l.trim())}`;
            i++;
            continue;
          }
          break;
        }
        const indent = indentWidth((b ?? o)![1]!);
        const mark = b ? '*' : '#';
        while (stack.length > 0 && stack[stack.length - 1]!.indent > indent) stack.pop();
        if (stack.length === 0 || stack[stack.length - 1]!.indent < indent) stack.push({ indent, mark });
        else stack[stack.length - 1]!.mark = mark;
        const text = b ? b[3]! : o![2]!;
        const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
        // A checked task item gets Jira's tick; an open one is plain text (`(x)` would draw a red cross).
        const body = task ? `${task[1] === ' ' ? '' : '(/) '}${inlineToWiki(task[2]!)}` : inlineToWiki(text);
        out.push(`${stack.map((s) => s.mark).join('')} ${body}`);
        i++;
      }
      out.push('');
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '');
}
