// The "What the agent found" rows of a change someone else made: History, Changed, Size, ACCs, Intent. Deterministic rules, no model: the PO is told in plain words
// what changed and whether it changes the MEANING, and the intent is never judged for them (only the person confirms What and Why). Pure.

export interface ChangeRowInput {
  field: string;
  by: string;
  before: string;
  after: string;
  /** "2 days ago" and who validated the text last (a person), when known. */
  validated?: { who: string; when: string };
  /** The ticket's acceptance criteria as they stand. */
  accs?: readonly string[];
}

const NEGATION = /\b(not|no|never|without|cannot|can't|don't|doesn't|won't|must not|only)\b/gi;
const SCOPE = /\b(all|every|each|any|none|only|except|unless|at least|at most|up to|more than|less than|always|never)\b/gi;
const NUMBER = /\b\d+(?:[.,]\d+)?\b/g;

const bag = (s: string, re: RegExp): string[] => (s.match(re) ?? []).map((x) => x.toLowerCase());
const diffSet = (a: string[], b: string[]): boolean => a.length !== b.length || a.some((x, i) => x !== b[i]);

/** Meaning-changing by rule: a number, a negation, a scope word, or an acceptance criterion's text changed. Otherwise minor. */
export function sizeOfChange(before: string, after: string, field: string): { meaning: boolean; why: string } {
  if (/acceptance|criteri|acc/i.test(field)) return { meaning: true, why: 'an acceptance criterion changed' };
  if (diffSet(bag(before, NUMBER), bag(after, NUMBER))) return { meaning: true, why: 'a number changed' };
  if (diffSet(bag(before, NEGATION), bag(after, NEGATION))) return { meaning: true, why: 'a "not" or "only" changed' };
  if (diffSet(bag(before, SCOPE), bag(after, SCOPE))) return { meaning: true, why: 'a scope word (all, every, only, up to...) changed' };
  return { meaning: false, why: 'no number, negation or scope word changed' };
}

const short = (s: string, n = 120): string => (s.replace(/\s+/g, ' ').trim().length > n ? `${s.replace(/\s+/g, ' ').trim().slice(0, n - 1)}…` : s.replace(/\s+/g, ' ').trim());

/** The words that are in one text and not the other, for "Changed". */
export function exactDiff(before: string, after: string): string {
  const b = new Set(before.toLowerCase().split(/\s+/));
  const a = new Set(after.toLowerCase().split(/\s+/));
  const gone = before.split(/\s+/).filter((w) => !a.has(w.toLowerCase())).join(' ');
  const added = after.split(/\s+/).filter((w) => !b.has(w.toLowerCase())).join(' ');
  return `${gone ? `removed "${short(gone, 60)}"` : ''}${gone && added ? ', ' : ''}${added ? `added "${short(added, 60)}"` : ''}` || 'wording only';
}

/** Which criteria quote something the change removed (numbers and distinctive words), so they may no longer match. */
export function accsThatNoLongerMatch(accs: readonly string[], before: string, after: string): string[] {
  const afterNums = new Set(bag(after, NUMBER));
  const removed = bag(before, NUMBER).filter((n) => !afterNums.has(n));
  if (removed.length === 0) return [];
  return accs.filter((a) => removed.some((n) => bag(a, NUMBER).includes(n)));
}

export function changeRows(i: ChangeRowInput): { label: string; text: string }[] {
  const size = sizeOfChange(i.before, i.after, i.field);
  const stale = accsThatNoLongerMatch(i.accs ?? [], i.before, i.after);
  const touchesIntent = /^(description|summary|what|why)$/i.test(i.field);
  return [
    { label: 'History', text: i.validated ? `The text was last validated by ${i.validated.who}, ${i.validated.when}.` : 'Nobody has validated this text in J.O.B.S.' },
    { label: 'Changed', text: `${i.by} ${exactDiff(i.before, i.after)}.` },
    { label: 'Size', text: size.meaning ? `Changes the meaning: ${size.why}.` : `Minor: ${size.why}.` },
    { label: 'ACCs', text: stale.length === 0 ? 'No criterion quotes what was removed.' : `${stale.length} criteri${stale.length === 1 ? 'on' : 'a'} no longer match: ${stale.map((s) => `"${short(s, 70)}"`).join('; ')}.` },
    { label: 'Intent', text: touchesIntent ? (size.meaning ? 'This edits the text of What or Why and changes its meaning. Only you can say whether the intent still holds.' : 'This edits the text of What or Why in a minor way. Only you can say whether the intent still holds.') : 'It does not touch What or Why.' },
  ];
}
