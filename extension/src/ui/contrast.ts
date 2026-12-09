// WCAG 2.2 contrast of the webviews' colour tokens, computed from the stylesheets themselves (no browser): a small evaluator for the CSS the
// pages use for colour (hex, `transparent`, `var()` with fallbacks, `color-mix(in srgb, …)`), the relative-luminance formula, and readers that
// pull custom properties and declarations out of a stylesheet's text. Dev/test tooling only: never imported by the extension. Free of `vscode`.

export interface Rgba {
  r: number;
  g: number;
  b: number;
  /** 0..1 */
  a: number;
}

const NAMED: Record<string, Rgba> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
};

export function parseHex(s: string): Rgba {
  const h = s.trim().replace(/^#/, '');
  const full = h.length <= 4 ? h.split('').map((c) => c + c).join('') : h;
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(full)) throw new Error(`not a hex colour: ${s}`);
  const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? n(6) / 255 : 1 };
}

/** `color-mix(in srgb, a p%, b)`: CSS Color 5, premultiplied alpha, gamma-encoded sRGB (what the browser computes). */
export function mixSrgb(a: Rgba, b: Rgba, p: number): Rgba {
  const alpha = a.a * p + b.a * (1 - p);
  if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const ch = (k: 'r' | 'g' | 'b') => (a[k] * a.a * p + b[k] * b.a * (1 - p)) / alpha;
  return { r: ch('r'), g: ch('g'), b: ch('b'), a: alpha };
}

/** `top` painted over an opaque `under`. */
export function over(top: Rgba, under: Rgba): Rgba {
  const a = top.a;
  const ch = (k: 'r' | 'g' | 'b') => top[k] * a + under[k] * (1 - a);
  return { r: ch('r'), g: ch('g'), b: ch('b'), a: 1 };
}

function linear(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of an opaque colour. */
export function luminance(c: Rgba): number {
  return 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b);
}

/** WCAG contrast ratio, 1..21. A translucent text colour is painted over the background first. */
export function contrast(text: Rgba, background: Rgba): number {
  const bg = background.a < 1 ? over(background, NAMED.black) : background;
  const fg = text.a < 1 ? over(text, bg) : text;
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export function hex(c: Rgba): string {
  const h = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}${c.a < 1 ? h(c.a * 255) : ''}`;
}

/** Custom properties by name (`--bg`), each an unevaluated CSS value. */
export type Env = Readonly<Record<string, string>>;

/** Split on a top-level separator (not one inside parentheses). */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === sep && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const args = (s: string): string[] => splitTop(s, ',');

/** Evaluate a CSS colour value against custom properties. Throws on anything it cannot compute, so a test never passes on a guess. */
export function evalColor(value: string, env: Env, seen: readonly string[] = []): Rgba {
  const v = value.trim();
  if (v.startsWith('#')) return parseHex(v);
  const named = NAMED[v.toLowerCase()];
  if (named) return named;
  const fn = /^([a-z-]+)\((.*)\)$/is.exec(v);
  if (!fn) throw new Error(`cannot evaluate colour: ${v}`);
  const [, name, body] = fn;
  if (name === 'var') {
    const [prop, ...rest] = args(body);
    if (seen.includes(prop)) throw new Error(`var cycle: ${[...seen, prop].join(' -> ')}`);
    const def = env[prop];
    if (def !== undefined) return evalColor(def, env, [...seen, prop]);
    if (rest.length) return evalColor(rest.join(', '), env, seen);
    throw new Error(`undefined custom property ${prop}`);
  }
  if (name === 'color-mix') {
    const [space, a, b] = args(body);
    if (space !== 'in srgb') throw new Error(`unsupported colour space: ${space}`);
    const part = (s: string) => {
      const m = /^(.*?)(?:\s+([\d.]+)%)?$/s.exec(s) as RegExpExecArray;
      return { color: evalColor(m[1], env, seen), pct: m[2] === undefined ? undefined : Number(m[2]) / 100 };
    };
    const pa = part(a);
    const pb = part(b);
    const p = pa.pct ?? (pb.pct === undefined ? 0.5 : 1 - pb.pct);
    return mixSrgb(pa.color, pb.color, p);
  }
  throw new Error(`unsupported colour function: ${name}()`);
}

interface Rule {
  selectors: string[];
  body: string;
}

/** The top-level rules of a stylesheet (at-rules' contents are skipped: @media, @container and @keyframes are layout, not colour). */
export function rules(css: string): Rule[] {
  const out: Rule[] = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    const head = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === '{') depth++;
      if (text[j] === '}') depth--;
      j++;
    }
    if (!head.startsWith('@')) out.push({ selectors: splitTop(head, ','), body: text.slice(open + 1, j - 1) });
    i = j;
  }
  return out;
}

function declarations(body: string): [string, string][] {
  return splitTop(body, ';')
    .filter((d) => d.includes(':'))
    .map((d) => {
      const k = d.indexOf(':');
      return [d.slice(0, k).trim(), d.slice(k + 1).trim().replace(/\s*!important$/, '')] as [string, string];
    });
}

/** The custom properties the rules for `selector` set, later rules winning. */
export function customProps(css: string, selector: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const r of rules(css)) if (r.selectors.includes(selector)) for (const [k, v] of declarations(r.body)) if (k.startsWith('--')) env[k] = v;
  return env;
}

/** The value of `prop` in the last rule whose selector list holds `selector` exactly (shorthand `background` counts for `background-color`). */
export function declared(css: string, selector: string, prop: string): string {
  let found: string | undefined;
  for (const r of rules(css)) {
    if (!r.selectors.includes(selector)) continue;
    for (const [k, v] of declarations(r.body)) if (k === prop || (prop === 'background' && k === 'background-color')) found = v;
  }
  if (found === undefined) throw new Error(`no ${prop} declared for ${selector}`);
  return found;
}
