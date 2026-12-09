// Jira wiki markup to Markdown, for the descriptions J.O.B.S reads. Pure.
// Ported from ankitpokhrel/jira-cli pkg/md/jirawiki/parser.go (Copyright (c) 2022 Ankit Pokhrel, MIT: see THIRD-PARTY-NOTICES). Same
// two passes, same tokens, same quirks (for example a bold line ends with a blank line), checked against the upstream test cases in
// wikiToMarkdown.test.ts. One deliberate change: a `{code}` / `{noformat}` on the LAST line returned a column number as the line
// number upstream (which can loop); here it returns the line number. Two more: the line break after the second-to-last plain line is kept (upstream dropped it, joining two lines), and the text of a
// list item goes through the same pass (bold and links inside a bullet).
// Outside code blocks, Jira's empty `{}` separators
// go (`{*}bold{*}` is `*bold*`, `{{{}name{}}}` is `{{name}}`), and `{{monospace}}` is inline code, its text kept as written (a `*` in it is no bold).

const NEWLINE = '\n';
const CR = '\r';

const TAG_QUOTE = '{quote}';
const TAG_PANEL = '{panel}';
const TAG_CODE = '{code}';
const TAG_NOFORMAT = '{noformat}';
const TAG_TABLE = '||';

const VALID_TAGS = ['h1.', 'h2.', 'h3.', 'h4.', 'h5.', 'h6.', 'bq.', TAG_QUOTE, TAG_PANEL, TAG_CODE, TAG_NOFORMAT, '[', '#', '*', TAG_TABLE];

const REPLACEMENTS: Record<string, string> = {
  'h1.': '#',
  'h2.': '##',
  'h3.': '###',
  'h4.': '####',
  'h5.': '#####',
  'h6.': '######',
  '{quote}': '> ',
  '{panel}': '---',
  'bq.': '>',
  '{code}': '```',
  '{noformat}': '```',
  '#': '-',
  '*': '**',
  '||': '|',
};

type Family = 'text-effect' | 'list' | 'heading' | 'inline-quote' | 'link' | 'code' | 'table' | 'other';

interface Token {
  tag: string;
  family: Family;
  attrs: Record<string, string>;
  startIdx: number;
  endIdx: number;
}

/** Jira wiki markup as Markdown. */
export function wikiToMarkdown(input: string): string {
  if (!input) return input;
  const spans: string[] = [];
  const prepared = outsideCode(input, (text) =>
    stripSeparators(text).replace(/\{\{(.+?)\}\}(?!\})/g, (_m, inner: string) => {
      spans.push(inner);
      return `${SPAN_OPEN}${spans.length - 1}${SPAN_CLOSE}`;
    }),
  );
  const out = secondPass(firstPass(prepared));
  return spans.length ? out.replace(new RegExp(`${SPAN_OPEN}(\\d+)${SPAN_CLOSE}`, 'g'), (_m, n: string) => `\`${spans[Number(n)]}\``) : out;
}

/** Private-use marks around a monospace span while the passes run: no wiki token reads them. */
const SPAN_OPEN = '\uE000';
const SPAN_CLOSE = '\uE001';

/** Jira's empty-macro separators: `{*}` `{_}` `{+}` `{-}` `{^}` `{~}` `{??}` are the effect mark itself, a bare `{}` is nothing. */
export function stripSeparators(text: string): string {
  return text.replace(/\{([*_+\-^~]|\?\?)\}/g, '$1').replace(/\{\}/g, '');
}

/** Applies `fn` to the text outside `{code}` / `{noformat}` blocks; the blocks are kept exactly. */
function outsideCode(text: string, fn: (s: string) => string): string {
  const re = /\{(code|noformat)(?::[^}]*)?\}[\s\S]*?\{\1\}/g;
  let out = '';
  let at = 0;
  for (const m of text.matchAll(re)) {
    out += fn(text.slice(at, m.index)) + m[0];
    at = m.index + m[0].length;
  }
  return out + fn(text.slice(at));
}

function firstPass(input: string): string[] {
  const lines: string[] = [];
  const size = input.length;
  let beg = 0;
  while (beg < size) {
    let end = beg;
    while (end < size && input[end] !== CR && input[end] !== NEWLINE) end++;
    lines.push(input.slice(beg, end));
    while (end < size && input[end] === CR) end++;
    beg = end + 1;
  }
  return lines;
}

function secondPass(lines: string[]): string {
  let out = '';
  let lineNum = 0;
  while (lineNum < lines.length) {
    const line = lines[lineNum]!;
    const tokens = tokenize(line);
    if (tokens.length === 0) {
      out += line;
      lineNum++;
      if (lineNum < lines.length && lines[lineNum]!.trim() !== TAG_PANEL) out += NEWLINE; // (a closing {panel} supplies its own break) // a line break whenever a line follows (upstream's `length - 1` dropped the break after the second-to-last plain line)
      continue;
    }
    let beg = 0;
    outer: while (beg < line.length) {
      let end = beg;
      const token = tokens.find((t) => t.startIdx === beg);
      if (token) {
        switch (token.family) {
          case 'text-effect':
            [end, out] = handleTextEffects(token, line, out);
            break;
          case 'heading':
            [end, out] = handleHeadings(token, line, out);
            break;
          case 'inline-quote':
            [end, out] = handleInlineBlockQuote(token, line, out);
            break;
          case 'list':
            [end, out] = handleList(token, line, out);
            break;
          case 'code': {
            let next: number;
            [next, out] = handleFencedCodeBlock(token, lineNum, lines, out);
            lineNum = next;
            break outer;
          }
          case 'link':
            [end, out] = handleReferenceLink(token, line, out);
            break;
          case 'table':
            [end, out] = handleTable(token, line, out);
            break;
          case 'other':
            if (token.tag === TAG_QUOTE) {
              // An end index at the end of the line is a closing token: it is ignored.
              if (token.endIdx !== line.length - 1) out += `\n${REPLACEMENTS[token.tag]}`;
            } else {
              out += `\n${REPLACEMENTS[token.tag] ?? ''}`;
            }
            if (token.tag === TAG_PANEL) {
              const title = token.attrs.title;
              if (title !== undefined) out += `\n**${title}**\n`;
              if (token.endIdx !== line.length - 1) out += NEWLINE;
            }
            end = token.endIdx;
            break;
        }
      } else {
        out += line[beg];
      }
      end++;
      beg = end;
    }
    lineNum++;
    out += NEWLINE;
  }
  return out;
}

function tokenize(rawLine: string): Token[] {
  const line = rawLine.trim();
  const tokens: Token[] = [];
  const size = line.length;
  let beg = 0;
  outer: while (beg < size - 1) {
    let end: number;
    const family = tagFamily(line, beg);
    switch (family) {
      case 'text-effect': {
        end = beg + 1;
        while (end < line.length && line[end] !== line[beg]) end++;
        const word = end < size - 1 ? line.slice(beg, end + 1) : line.slice(beg, end);
        tokens.push({ tag: word, family, attrs: {}, startIdx: beg, endIdx: end });
        end++;
        break;
      }
      case 'heading':
      case 'inline-quote': {
        end = beg + 1;
        while (end < line.length && line[end] !== '.') end++;
        tokens.push({ tag: line.slice(beg, end + 1), family, attrs: {}, startIdx: beg, endIdx: end });
        break outer;
      }
      case 'list': {
        end = beg + 1;
        while (end < line.length && line[end] === line[beg]) end++;
        tokens.push({ tag: line.slice(beg, end), family, attrs: {}, startIdx: beg, endIdx: end });
        end++;
        break;
      }
      case 'link': {
        end = beg + 1;
        while (end < line.length && line[end] !== ']') end++;
        tokens.push({ tag: line.slice(beg, end + 1), family, attrs: {}, startIdx: beg, endIdx: end });
        break;
      }
      case 'table': {
        end = line.length - 1;
        tokens.push({ tag: line, family, attrs: {}, startIdx: beg, endIdx: end });
        break;
      }
      default: {
        end = beg + 1;
        while (end < size && line[end] !== '*' && line[end] !== '{' && line[end] !== '}' && line[end] !== '[' && line[end] !== ']') end++;
        if (end !== size && line[end] !== '*' && line[end] !== '{' && line[end] !== '[') end++;
        const [word, attrs] = extractAttributes(line.slice(beg, end));
        if (VALID_TAGS.includes(word)) {
          tokens.push({ tag: word, family: word === TAG_CODE || word === TAG_NOFORMAT ? 'code' : 'other', attrs, startIdx: beg, endIdx: end - 1 });
        }
      }
    }
    beg = end;
  }
  return tokens;
}

/** `{panel:title=Panel Title|bgColor=#fff}` gives `{panel}` and the `title` (the only attribute used). */
function extractAttributes(token: string): [string, Record<string, string>] {
  const attrs: Record<string, string> = {};
  if (token[0] !== '{' || !token.includes(':')) return [token, attrs];
  const pieces = token.split(':');
  if (pieces.length !== 2 || pieces[1] === '') return [token, attrs];
  const tag = `${pieces[0]}}`;
  const meta = pieces[1]!.slice(0, pieces[1]!.length - 1);
  for (const m of meta.split('|')) {
    const props = m.split('=');
    if (props.length === 1) attrs.title = props[0]!;
    else if (props[0] === 'title') attrs.title = props[1]!;
  }
  return [tag, attrs];
}

function tagFamily(line: string, beg: number): Family {
  const c = line[beg]!;
  const next = line[beg + 1]!;
  if (c === '*' && next !== ' ' && next !== c) return 'text-effect';
  if ((c === '#' || c === '*') && (next === ' ' || next === c)) return 'list';
  if (line.length >= 3 && c === 'h' && line[2] === '.') return 'heading';
  if (line.length >= 3 && c === 'b' && line[2] === '.') return 'inline-quote';
  if (c === '[') {
    let end = beg + 1;
    while (end < line.length && line[end] !== ']') end++;
    if (end < line.length && line[end] === ']') return 'link';
  }
  if (line.length - 1 !== beg && c === '|' && line[line.length - 1] === '|') return 'table';
  return 'other';
}

type Handled = [end: number, out: string];

function handleTextEffects(t: Token, line: string, out: string): Handled {
  const word = line.slice(t.startIdx + 1, t.endIdx);
  const mark = REPLACEMENTS[line[t.startIdx]!] ?? '';
  out += mark + word + mark;
  if (t.endIdx === line.length - 1) out += NEWLINE;
  return [t.endIdx, out];
}

function handleHeadings(t: Token, line: string, out: string): Handled {
  const word = line.slice(t.endIdx + 1);
  out += (REPLACEMENTS[t.tag] ?? '') + word;
  return [t.endIdx + word.length, out];
}

function handleInlineBlockQuote(t: Token, line: string, out: string): Handled {
  const word = line.slice(t.endIdx + 1);
  out += `\n${REPLACEMENTS[t.tag] ?? ''}${word}`;
  return [t.endIdx + word.length, out];
}

function handleList(t: Token, line: string, out: string): Handled {
  let end = t.endIdx + 1;
  for (let i = t.startIdx; i < t.endIdx - 1; i++) out += '\t';
  if (end >= line.length) return [t.endIdx, `${out}-`];
  // Upstream copied the item text as it was; its own bold, links and the like are converted here too.
  const rem = secondPass(firstPass(line.slice(end).trim())).replace(/\n+$/, '');
  out += `- ${rem}`;
  end += rem.length + 1;
  return [end, out];
}

function checkForInlineClose(line: string): number {
  const n = line.length;
  if (n > TAG_CODE.length && line.slice(n - TAG_CODE.length) === TAG_CODE) return n - TAG_CODE.length;
  if (n > TAG_NOFORMAT.length && line.slice(n - TAG_NOFORMAT.length) === TAG_NOFORMAT) return n - TAG_NOFORMAT.length;
  return 0;
}

/** Returns the line number the pass continues after. */
function handleFencedCodeBlock(t: Token, idx: number, lines: string[], out: string): [number, string] {
  if (idx === lines.length - 1) return [idx, out];
  const fence = REPLACEMENTS[t.tag] ?? '```';
  out += `\n${fence}`;
  const title = t.attrs.title;
  if (title !== undefined) {
    const pieces = title.split('.');
    out += pieces.length === 2 ? pieces[1] : title;
  }
  out += NEWLINE;
  let i = idx + 1;
  for (; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === TAG_CODE || line === TAG_NOFORMAT) break;
    const x = checkForInlineClose(line);
    if (x > 0) {
      out += line.slice(0, x) + NEWLINE;
      break;
    }
    out += lines[i] + NEWLINE;
  }
  out += fence;
  return [i, out];
}

function handleReferenceLink(t: Token, line: string, out: string): Handled {
  if (line.length < 2) return [t.endIdx, out];
  const body = line.slice(t.startIdx + 1, t.endIdx);
  const pieces = body.split('|');
  out += pieces.length === 2 ? `[${pieces[0]}](${pieces[1]})` : `[](${pieces[0]})`;
  return [t.endIdx, out];
}

function handleTable(t: Token, line: string, out: string): Handled {
  if (line[1] !== '|') return [t.endIdx, out + line];
  const headers = line.split(TAG_TABLE).join(REPLACEMENTS[TAG_TABLE]!);
  const cols = headers.split('|');
  let sep = '';
  for (let i = 0; i < cols.length - 2; i++) sep += '|---';
  return [t.endIdx, `${out}${headers}\n${sep}|`];
}
