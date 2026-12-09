// Confluence storage format (XHTML with `ac:` / `ri:` macros) <-> Markdown, and storage -> plain text. Pure, no network.
//
// Ported in idea from pchuri/confluence-cli (MIT, Copyright (c) 2025 Confluence CLI Contributors; see THIRD-PARTY-NOTICES), whose
// `storageToMarkdown` / `markdownToStorage` handle the same constructs: headings, lists, tables, code macros, panels (info / note /
// warning / tip), links to pages and attachments, images, task lists, and the layout macros that carry no text (toc, children).
// Written fresh in TypeScript with no dependency: a small tolerant tag parser, then a renderer.

// ------------------------------------------------------------------------------------------------------------------ parsing

interface El {
  tag: string;
  attrs: Record<string, string>;
  kids: Node[];
}
type Node = El | string;

const VOID = new Set(['br', 'hr', 'img', 'col', 'input']);
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '—', hellip: '…', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

const TOKEN = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([\w:-]+)\s*>|<([\w:-]+)((?:\s+[\w:.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+|<)/g;
const ATTR = /([\w:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

/** CDATA sections are kept apart from text: a text node starting with this char is literal (not entity-decoded, not whitespace-collapsed). */
const RAW = '\u0000';

export function parseStorage(src: string): El {
  const root: El = { tag: '#root', attrs: {}, kids: [] };
  const stack: El[] = [root];
  const top = (): El => stack[stack.length - 1]!;
  for (const m of src.matchAll(TOKEN)) {
    if (m[1] !== undefined) top().kids.push(RAW + m[1]);
    else if (m[2]) {
      const name = m[2].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.tag === name) {
          stack.length = i;
          break;
        }
      }
    } else if (m[3]) {
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? '').matchAll(ATTR)) attrs[a[1]!.toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
      const el: El = { tag: m[3].toLowerCase(), attrs, kids: [] };
      top().kids.push(el);
      if (m[5] !== '/' && !VOID.has(el.tag)) stack.push(el);
    } else if (m[6] !== undefined) top().kids.push(m[6]);
  }
  return root;
}

const isEl = (n: Node): n is El => typeof n !== 'string';
const find = (el: El, tag: string): El | undefined => el.kids.find((k): k is El => isEl(k) && k.tag === tag);
const findAll = (el: El, tag: string): El[] => el.kids.filter((k): k is El => isEl(k) && k.tag === tag);

/** All text below `el`, CDATA included, markup dropped. */
function textOf(n: Node): string {
  if (typeof n === 'string') return n.startsWith(RAW) ? n.slice(1) : decodeEntities(n);
  if (n.tag === 'br') return '\n';
  return n.kids.map(textOf).join('');
}

// ---------------------------------------------------------------------------------------------------------------- rendering

interface Ctx {
  plain: boolean;
  /** Inside <pre> or a code macro: keep whitespace. */
  pre: boolean;
}

const BLOCK_GAP = '\n\n';
const SKIP_MACROS = new Set(['toc', 'children', 'pagetree', 'recently-updated', 'contentbylabel', 'livesearch', 'tasks-report-macro', 'excerpt-include', 'include', 'jira', 'anchor', 'profile', 'status-ignored']);
const PANELS: Record<string, string> = { info: 'Info', note: 'Note', warning: 'Warning', tip: 'Tip', panel: 'Panel' };

function param(el: El, name: string): string {
  for (const p of findAll(el, 'ac:parameter')) if (p.attrs['ac:name'] === name) return textOf(p).trim();
  return '';
}

function inlineOf(kids: Node[], ctx: Ctx): string {
  return kids.map((k) => render(k, ctx)).join('');
}

function listOf(el: El, ctx: Ctx, depth: number): string {
  const ordered = el.tag === 'ol';
  const lines: string[] = [];
  let n = 0;
  for (const li of el.kids) {
    if (!isEl(li) || li.tag !== 'li') continue;
    n++;
    const head: Node[] = [];
    const nested: string[] = [];
    for (const k of li.kids) {
      if (isEl(k) && (k.tag === 'ul' || k.tag === 'ol')) nested.push(listOf(k, ctx, depth + 1));
      else head.push(k);
    }
    const text = inlineOf(head, ctx).replace(/\s*\n\s*/g, ' ').trim();
    lines.push(`${'  '.repeat(depth)}${ordered ? `${n}.` : '-'} ${text}`.trimEnd());
    for (const x of nested) lines.push(x);
  }
  return lines.join('\n');
}

function tableOf(el: El, ctx: Ctx): string {
  const rows: { cells: string[]; header: boolean }[] = [];
  const collect = (node: El): void => {
    for (const k of node.kids) {
      if (!isEl(k)) continue;
      if (k.tag === 'tr') {
        const cells = k.kids.filter((c): c is El => isEl(c) && (c.tag === 'td' || c.tag === 'th'));
        rows.push({ header: cells.some((c) => c.tag === 'th'), cells: cells.map((c) => inlineOf(c.kids, ctx).replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|').trim()) });
      } else collect(k);
    }
  };
  collect(el);
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map((r) => r.cells.length));
  const line = (cells: string[]): string => `| ${Array.from({ length: width }, (_v, i) => cells[i] ?? '').join(' | ')} |`;
  if (ctx.plain) return rows.map((r) => r.cells.join(' | ')).join('\n');
  const out = [line(rows[0]!.cells), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map((r) => line(r.cells))];
  return out.join('\n');
}

function macro(el: El, ctx: Ctx): string {
  const name = (el.attrs['ac:name'] ?? '').toLowerCase();
  const rich = find(el, 'ac:rich-text-body');
  const plainBody = find(el, 'ac:plain-text-body');
  if (SKIP_MACROS.has(name)) return '';
  if (name === 'code' || name === 'noformat') {
    const code = plainBody ? textOf(plainBody).replace(/^\n+|\n+$/g, '') : '';
    return ctx.plain ? `${BLOCK_GAP}${code}${BLOCK_GAP}` : `${BLOCK_GAP}\`\`\`${param(el, 'language')}\n${code}\n\`\`\`${BLOCK_GAP}`;
  }
  if (name in PANELS) {
    const body = rich ? render(rich, ctx).trim() : '';
    const title = param(el, 'title') || PANELS[name]!;
    if (ctx.plain) return `${BLOCK_GAP}${title}: ${body}${BLOCK_GAP}`;
    return `${BLOCK_GAP}${`**${title}:** ${body}`.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')}${BLOCK_GAP}`;
  }
  if (name === 'expand') return `${BLOCK_GAP}${param(el, 'title') ? `**${param(el, 'title')}**${BLOCK_GAP}` : ''}${rich ? render(rich, ctx) : ''}${BLOCK_GAP}`;
  if (name === 'status') return `[${param(el, 'title') || 'status'}]`;
  return rich ? render(rich, ctx) : plainBody ? textOf(plainBody) : '';
}

function link(el: El, ctx: Ctx): string {
  const page = find(el, 'ri:page');
  const att = find(el, 'ri:attachment');
  const user = find(el, 'ri:user');
  const body = find(el, 'ac:link-body') ?? find(el, 'ac:plain-text-link-body');
  const bodyText = body ? inlineOf(body.kids, ctx).trim() : '';
  const label = bodyText || page?.attrs['ri:content-title'] || att?.attrs['ri:filename'] || (user ? '@user' : '') || el.attrs['ac:anchor'] || '';
  return label ? (ctx.plain ? label : `[${label}]`) : '';
}

function render(n: Node, ctx: Ctx): string {
  if (typeof n === 'string') {
    if (n.startsWith(RAW)) return n.slice(1);
    const t = decodeEntities(n);
    return ctx.pre ? t : t.replace(/\s+/g, ' ');
  }
  const kids = (): string => inlineOf(n.kids, ctx);
  switch (n.tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const t = kids().replace(/\s+/g, ' ').trim();
      return ctx.plain ? `${BLOCK_GAP}${t}${BLOCK_GAP}` : `${BLOCK_GAP}${'#'.repeat(Number(n.tag[1]))} ${t}${BLOCK_GAP}`;
    }
    case 'p': return `${BLOCK_GAP}${kids().trim()}${BLOCK_GAP}`;
    case 'br': return ctx.plain ? '\n' : '  \n';
    case 'hr': return ctx.plain ? BLOCK_GAP : `${BLOCK_GAP}---${BLOCK_GAP}`;
    case 'strong': case 'b': return ctx.plain ? kids() : wrap('**', kids());
    case 'em': case 'i': return ctx.plain ? kids() : wrap('_', kids());
    case 's': case 'del': case 'strike': return ctx.plain ? kids() : wrap('~~', kids());
    case 'code': return ctx.plain ? kids() : `\`${textOf(n)}\``;
    case 'a': {
      const t = kids().trim() || n.attrs.href || '';
      return ctx.plain || !n.attrs.href ? t : `[${t}](${n.attrs.href})`;
    }
    case 'pre': {
      const code = textOf(n).replace(/^\n+|\n+$/g, '');
      return ctx.plain ? `${BLOCK_GAP}${code}${BLOCK_GAP}` : `${BLOCK_GAP}\`\`\`\n${code}\n\`\`\`${BLOCK_GAP}`;
    }
    case 'ul': case 'ol': return `${BLOCK_GAP}${listOf(n, ctx, 0)}${BLOCK_GAP}`;
    case 'table': return `${BLOCK_GAP}${tableOf(n, ctx)}${BLOCK_GAP}`;
    case 'blockquote': {
      const body = kids().trim();
      return ctx.plain ? `${BLOCK_GAP}${body}${BLOCK_GAP}` : `${BLOCK_GAP}${body.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')}${BLOCK_GAP}`;
    }
    case 'img': return ctx.plain ? '' : `![${n.attrs.alt ?? ''}](${n.attrs.src ?? ''})`;
    case 'ac:image': {
      const att = find(n, 'ri:attachment');
      const url = find(n, 'ri:url');
      const src = att ? `attachment:${att.attrs['ri:filename'] ?? ''}` : (url?.attrs['ri:value'] ?? '');
      return ctx.plain ? '' : `![${att?.attrs['ri:filename'] ?? n.attrs['ac:alt'] ?? ''}](${src})`;
    }
    case 'ac:link': return link(n, ctx);
    case 'ac:structured-macro': return macro(n, ctx);
    case 'ac:task-list': {
      const lines: string[] = [];
      for (const t of findAll(n, 'ac:task')) {
        const done = textOf(find(t, 'ac:task-status') ?? '').trim() === 'complete';
        lines.push(`- ${ctx.plain ? '' : done ? '[x] ' : '[ ] '}${inlineOf(find(t, 'ac:task-body')?.kids ?? [], ctx).trim()}`.trimEnd());
      }
      return `${BLOCK_GAP}${lines.join('\n')}${BLOCK_GAP}`;
    }
    case 'time': return n.attrs.datetime ?? '';
    case 'ac:emoticon': return n.attrs['ac:emoji-fallback'] ?? '';
    case 'ac:parameter': case 'ac:plain-text-body': case 'ri:page': case 'ri:attachment': case 'ri:user': case 'ri:url': case 'ac:task-id': case 'ac:task-status': case 'colgroup': case 'script': case 'style': case 'ac:placeholder': case 'ac:inline-comment-marker-ignored':
      return '';
    case 'ac:link-body': case 'ac:plain-text-link-body': return '';
    case 'li': return `${BLOCK_GAP}${kids().trim()}${BLOCK_GAP}`;
    default: return kids();
  }
}

function wrap(mark: string, inner: string): string {
  const t = inner.trim();
  if (!t) return inner;
  const lead = /^\s*/.exec(inner)![0];
  const trail = /\s*$/.exec(inner)![0];
  return `${lead}${mark}${t}${mark}${trail}`;
}

const tidy = (s: string): string => `${s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;

/** Storage format as Markdown. */
export function storageToMarkdown(storage: string): string {
  return tidy(render(parseStorage(storage), { plain: false, pre: false }));
}

/** Storage format as plain text (no markup characters; tables as `a | b` lines). */
export function storageToText(storage: string): string {
  return tidy(render(parseStorage(storage), { plain: true, pre: false }));
}

// ------------------------------------------------------------------------------------------------------------ Markdown -> storage

const escHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SAFE_HREF = /^(?:https?:\/\/|mailto:|\/|#|[\w./-]+$)/i;

function inline(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    const c = src[i]!;
    if (c === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(src[i + 1]!)) {
      out += escHtml(src[i + 1]!);
      i += 2;
      continue;
    }
    let m: RegExpExecArray | null;
    if (c === '`' && (m = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest))) {
      out += `<code>${escHtml(m[2]!.trim())}</code>`;
      i += m[0].length;
      continue;
    }
    if (c === '!' && (m = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest))) {
      const src2 = m[2]!;
      if (src2.startsWith('attachment:')) out += `<ac:image><ri:attachment ri:filename="${escHtml(src2.slice(11))}" /></ac:image>`;
      else if (/^https?:\/\//i.test(src2)) out += `<ac:image><ri:url ri:value="${escHtml(src2)}" /></ac:image>`;
      else out += escHtml(m[1]!);
      i += m[0].length;
      continue;
    }
    if (c === '[' && (m = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest))) {
      out += SAFE_HREF.test(m[2]!) ? `<a href="${escHtml(m[2]!)}">${inline(m[1]!)}</a>` : inline(m[1]!);
      i += m[0].length;
      continue;
    }
    if ((c === '*' || c === '_') && (m = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/.exec(rest))) {
      out += `<strong>${inline(m[2]!)}</strong>`;
      i += m[0].length;
      continue;
    }
    if (c === '~' && (m = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest))) {
      out += `<s>${inline(m[1]!)}</s>`;
      i += m[0].length;
      continue;
    }
    if ((c === '*' || (c === '_' && !/\w/.test(src[i - 1] ?? ' '))) && (m = new RegExp(`^\\${c}(?=\\S)([\\s\\S]*?\\S)\\${c}(?!\\w)`).exec(rest))) {
      out += `<em>${inline(m[1]!)}</em>`;
      i += m[0].length;
      continue;
    }
    out += escHtml(c);
    i++;
  }
  return out;
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const LI = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line: string): string[] => {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return t.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
};

function codeMacro(lang: string, code: string): string {
  return `<ac:structured-macro ac:name="code">${lang ? `<ac:parameter ac:name="language">${escHtml(lang)}</ac:parameter>` : ''}<ac:plain-text-body><![CDATA[${code.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></ac:plain-text-body></ac:structured-macro>`;
}

interface Item {
  ordered: boolean;
  text: string;
  indent: number;
  kids: Item[];
}

function renderItems(items: Item[]): string {
  const groups: Item[][] = [];
  for (const it of items) {
    const g = groups[groups.length - 1];
    if (g && g[0]!.ordered === it.ordered) g.push(it);
    else groups.push([it]);
  }
  return groups
    .map((g) => `<${g[0]!.ordered ? 'ol' : 'ul'}>${g.map((it) => `<li>${inline(it.text)}${it.kids.length > 0 ? renderItems(it.kids) : ''}</li>`).join('')}</${g[0]!.ordered ? 'ol' : 'ul'}>`)
    .join('');
}

/** Markdown as storage format. Raw HTML in the Markdown is escaped, never passed through. */
export function markdownToStorage(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  const startsBlock = (l: string): boolean => FENCE.test(l) || HEADING.test(l) || HR.test(l) || LI.test(l) || /^\s*>/.test(l);
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      i++;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = FENCE.exec(line))) {
      const fence = m[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`).test(lines[i]!)) body.push(lines[i++]!);
      i++;
      out.push(codeMacro(m[2]!, body.join('\n')));
      continue;
    }
    if ((m = HEADING.exec(line))) {
      out.push(`<h${m[1]!.length}>${inline(m[2]!)}</h${m[1]!.length}>`);
      i++;
      continue;
    }
    if (HR.test(line)) {
      out.push('<hr />');
      i++;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() !== '' && lines[i]!.includes('|')) rows.push(cells(lines[i++]!));
      const tr = (cs: string[], tag: string): string => `<tr>${cs.map((c) => `<${tag}>${inline(c)}</${tag}>`).join('')}</tr>`;
      out.push(`<table><tbody>${tr(head, 'th')}${rows.map((r) => tr(r, 'td')).join('')}</tbody></table>`);
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*> ?/, ''));
      out.push(`<blockquote>${markdownToStorage(body.join('\n'))}</blockquote>`);
      continue;
    }
    if (LI.test(line)) {
      const roots: Item[] = [];
      const stack: Item[] = [];
      while (i < lines.length && lines[i]!.trim() !== '') {
        const lm = LI.exec(lines[i]!);
        if (!lm) {
          if (stack.length === 0 || startsBlock(lines[i]!)) break;
          stack[stack.length - 1]!.text += ` ${lines[i]!.trim()}`;
          i++;
          continue;
        }
        const item: Item = { ordered: /\d/.test(lm[2]!), text: lm[3]!, indent: lm[1]!.replace(/\t/g, '    ').length, kids: [] };
        while (stack.length > 0 && stack[stack.length - 1]!.indent >= item.indent) stack.pop();
        if (stack.length > 0) stack[stack.length - 1]!.kids.push(item);
        else roots.push(item);
        stack.push(item);
        i++;
      }
      out.push(renderItems(roots));
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== '' && !(para.length > 0 && startsBlock(lines[i]!))) para.push(lines[i++]!.trim());
    out.push(`<p>${inline(para.join('\n'))}</p>`);
  }
  return out.join('');
}
