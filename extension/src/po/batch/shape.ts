// What a
// pasted text is, one ticket or several, decided by a rule first. The rule:
//   - one line, or one text in paragraphs (a long line, prose over several paragraphs) is ONE ticket, however long;
//   - a list (bullets or numbers on its lines) with no heading, or short lines about different things, is SEVERAL (a batch: one per line or list item);
//   - short lines about the same thing, a heading over a list, or a mix: the rule cannot tell (`unsure`): the model is asked, and the rule's lean is the
//     answer when there is no model.
// The person sees the decision and switches it in one click before anything is drafted. Pure (no model, no clock).

import { lineKey, rawLines } from './split.js';

export type ShapeKind = 'one' | 'many';

export interface Shape {
  kind: ShapeKind | 'unsure';
  /** What the rule would pick when it cannot tell. */
  lean: ShapeKind;
  /** How many tickets a split makes (one per line or list item, repeats counted; the split merges them). */
  items: number;
  /** One line, in words, of why. */
  why: string;
}

const BULLET = /^\s*(?:[-*•◦]|\d{1,3}[.)])\s+/;
/** A line longer than this is prose, not a list item. */
const PROSE = 160;
const STOP = new Set('the and for with that this when then from into are was were not but can should would could have has had our you your they their them its all any also after before about there here than what which who will just only more some been being does did done over under onto out off very'.split(' '));

/** The words a line is about: no stop words, no short words, a plural's s dropped. */
const topicWords = (line: string): Set<string> =>
  new Set(
    lineKey(line)
      .split(' ')
      .filter((w) => w.length > 2 && !STOP.has(w))
      .map((w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w)),
  );

/** Two lines are about the same thing when half the words of the shorter one are in the other. */
const related = (a: Set<string>, b: Set<string>): boolean => {
  const small = a.size <= b.size ? a : b;
  const big = small === a ? b : a;
  if (small.size === 0) return false;
  let shared = 0;
  for (const w of small) if (big.has(w)) shared += 1;
  return shared / small.size >= 0.5;
};

/** How many separate subjects the lines have (lines about the same thing join one subject). */
export function topicsOf(lines: readonly string[]): number {
  const sets = lines.map(topicWords);
  const group = lines.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i]!)));
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) if (related(sets[i]!, sets[j]!)) group[root(j)] = root(i);
  return new Set(lines.map((_, i) => root(i))).size;
}

export function shapeOf(text: string): Shape {
  const t = text.replace(/\r\n?/g, '\n').trim();
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  const items = rawLines(t).length;
  if (lines.length <= 1) return { kind: 'one', lean: 'one', items: Math.max(items, 1), why: 'It is one line.' };
  const bullets = lines.filter((l) => BULLET.test(l)).length;
  const paragraphs = t.split(/\n\s*\n/).filter((p) => p.trim()).length;
  const prose = lines.some((l) => l.length > PROSE) || (paragraphs > 1 && t.split(/\n\s*\n/).some((p) => p.trim().split('\n').length > 1));
  if (bullets >= 2) {
    const listed = lines.filter((l) => BULLET.test(l));
    const head = lines.length - bullets;
    // a list under a heading ("Guest basket:") may be one ticket's details: the rule cannot tell
    if (head > 0 || prose) return { kind: 'unsure', lean: topicsOf(listed) > 1 ? 'many' : 'one', items, why: `A list of ${bullets} under a heading.` };
    return { kind: 'many', lean: 'many', items, why: `A list of ${bullets} items.` };
  }
  if (prose) return { kind: 'one', lean: 'one', items, why: paragraphs > 1 ? `One text in ${paragraphs} paragraphs.` : 'One long text.' };
  const topics = topicsOf(lines);
  if (topics === lines.length) return { kind: 'many', lean: 'many', items, why: `${lines.length} lines about different things.` };
  if (topics === 1) return { kind: 'unsure', lean: 'one', items, why: `${lines.length} lines about the same thing.` };
  return { kind: 'unsure', lean: 'many', items, why: `${lines.length} lines, ${topics} different things.` };
}

/** The prompt for the model when the rule cannot tell. Its answer: `{"tickets": "one"}` or `{"tickets": "many"}`. */
export function shapePrompt(text: string): string {
  return [
    'A product owner pasted the text below into a ticket tool. Decide if it describes ONE ticket (one topic, perhaps with its details, steps or criteria)',
    'or SEVERAL separate tickets (distinct items, each its own piece of work). Answer with JSON only: {"tickets": "one"} or {"tickets": "many"}.',
    '',
    'TEXT:',
    text.slice(0, 6000),
  ].join('\n');
}

/** The model's answer, or undefined when it cannot be read. */
export function shapeAnswer(raw: string): ShapeKind | undefined {
  const m = /"tickets"\s*:\s*"(one|many)"/i.exec(raw);
  return m ? (m[1]!.toLowerCase() as ShapeKind) : undefined;
}
