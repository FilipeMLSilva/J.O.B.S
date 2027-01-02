// For the tests that read source text to see that two parts are connected. What matters is that the same names and words are still
// together in one place, not how the line is written: a renamed local, one more argument or a new line break must not fail a test.
import assert from 'node:assert/strict';

/** How far apart (characters, comments removed) the names of one connection may be. */
export const WIRED_SPAN = 600;

const wordChar = /[\w$]/;

/** The source without its comments. Text in quotes stays: ids and messages are part of what is checked. */
export function withoutComments(src: string): string {
  return src.replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1|\/\*[\s\S]*?\*\/|(^|[^:\\/])\/\/[^\n]*/g, (all: string, quote?: string, before?: string) => (quote ? all : (before ?? '')));
}

function places(text: string, name: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const left = at > 0 && wordChar.test(name[0]!) && wordChar.test(text[at - 1]!);
    const end = at + name.length;
    const right = end < text.length && wordChar.test(name[name.length - 1]!) && wordChar.test(text[end]!);
    if (!left && !right) out.push(at);
  }
  return out;
}

/** The names that are nowhere, or null when all of them stand together. An empty list means: all exist, but not in one place. */
export function notWired(src: string, names: readonly string[], span = WIRED_SPAN): string[] | null {
  const text = withoutComments(src);
  const at = names.map((n) => places(text, n));
  const gone = names.filter((_, i) => at[i]!.length === 0);
  if (gone.length) return gone;
  const rare = at.reduce((a, b) => (b.length < a.length ? b : a));
  return rare.some((p) => at.every((l) => l.some((q) => Math.abs(q - p) <= span))) ? null : [];
}

export function assertWired(src: string, names: readonly string[], message?: string): void {
  const gone = notWired(src, names);
  if (gone === null) return;
  const why = gone.length ? `no longer in the source: ${gone.join(', ')}` : `no longer in one place: ${names.join(', ')}`;
  assert.fail(message ? `${message} (${why})` : why);
}
