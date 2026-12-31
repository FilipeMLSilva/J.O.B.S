// J4/J5: the commit message a pipeline commit uses (`jobs.git.commitMessage`). Pure; no `vscode`.
// The branch name is rendered by the sidecar (`adhoc/branchName`), the one place the pattern is applied, so the
// ad-hoc branch, the re-key and this pipeline's suggestion can never disagree.

export const DEFAULT_COMMIT_MESSAGE = '{TICKET} {headline}';

/** A ticket title as a commit headline: one line, single-spaced. */
export function headlineOf(title: string): string {
  return title.replace(/\s+/g, ' ').trim();
}

/** `{TICKET}` the key in upper case, `{ticket}` in lower case, `{headline}` the ticket title. the title is not cut mid-sentence; over 200 characters the subject is capped at a word and the whole message is the body. Was: never
 * cut (a cut title read as a different sentence: "Back from the cart view leads to the main page"). A message that renders empty falls
 * back to the key alone. */
export function renderCommitMessage(template: string, key: string, title: string): string {
  const t = template.trim() || DEFAULT_COMMIT_MESSAGE;
  // Replacement FUNCTIONS, not strings: a title that holds `$&`, `$1` or `$'` is text, not a replacement pattern.
  const full = t
    .replace(/\{TICKET\}/g, () => key.toUpperCase())
    .replace(/\{ticket\}/g, () => key.toLowerCase())
    .replace(/\{headline\}/g, () => headlineOf(title))
    .trim();
  if (!full) return key.toUpperCase();
  // The subject is capped (a commit-msg hook's header-max-length rejects a very long one, and "fix the code" is not the answer to a long title):
  // at a word boundary, with the whole message in the body, so nothing is lost.
  return [...full].length <= COMMIT_SUBJECT_MAX ? full : `${capSubject(full)}${'\n'}${'\n'}${full}`;
}

/** The longest commit subject J.O.B.S writes (characters). */
export const COMMIT_SUBJECT_MAX = 200;

/** `text` cut to at most `max` characters at a word boundary (by characters, never through an emoji); a single long word is cut by characters. */
export function capSubject(text: string, max = COMMIT_SUBJECT_MAX): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max).join('');
  const atWord = /\s/.test(chars[max]!) ? head : head.replace(/\s+\S*$/, '');
  return (atWord.trim().length >= max / 2 ? atWord : head).trimEnd();
}

/**
 * A Bug's title says what is wrong, so as a commit subject it read as if the change made the bug. It becomes the fix of
 * it: `[SHOP] Fix: Back from the cart view leads to the main page instead of ...` (leading `[TAG]`s stay first). A title that already
 * says fix, or a template that is a `fix(...)` commit, is left as it is.
 */
export function commitHeadline(title: string, type: string | undefined, template = ''): string {
  const plain = headlineOf(title);
  if (!type || !/\b(bug|defect|incident|problem)\b/i.test(type) || /\bfix\(/i.test(template)) return plain;
  const m = /^((?:\[[^\]]*\]\s*)*)(.*)$/.exec(plain)!;
  const tags = m[1]!.trim();
  const rest = m[2]!.trim();
  if (!rest || /^(fix|fixes|fixed|hotfix)\b/i.test(rest)) return plain;
  return `${tags ? `${tags} ` : ''}Fix: ${rest}`;
}

/** The subject shapes a repo's history is checked for, most specific first, each with the template that writes it. */
const SHAPES: { re: (k: string) => RegExp; template: (m: RegExpExecArray) => string }[] = [
  { re: (k) => new RegExp(`^\\[${k}\\]\\s+-\\s+\\S`), template: () => '[{TICKET}] - {headline}' },
  { re: (k) => new RegExp(`^\\[${k}\\]:\\s+\\S`), template: () => '[{TICKET}]: {headline}' },
  { re: (k) => new RegExp(`^\\[${k}\\]\\s+\\S`), template: () => '[{TICKET}] {headline}' },
  { re: (k) => new RegExp(`^([a-z]+)\\(${k}\\):\\s+\\S`), template: (m) => `${m[1]}({TICKET}): {headline}` },
  { re: (k) => new RegExp(`^${k}:\\s+\\S`), template: () => '{TICKET}: {headline}' },
  { re: (k) => new RegExp(`^${k}\\s+-\\s+\\S`), template: () => '{TICKET} - {headline}' },
  { re: (k) => new RegExp(`^${k}\\s+\\S`), template: () => '{TICKET} {headline}' },
];

/**
 * The commit subject shape the repo's own history uses (`git log`), as a `jobs.git.commitMessage` template: the
 * shape most of its ticket commits share (at least 3, and 60% of them). `undefined` when the history shows none. Only the key's project is
 * looked at (`ABC-1` for `ABC-1`), so another project's commits never decide.
 */
export function commitShapeOf(subjects: readonly string[], key: string): string | undefined {
  const project = /^([A-Z][A-Z0-9_]*)-\d+$/i.exec(key.trim())?.[1]?.toUpperCase();
  if (!project) return undefined;
  const k = `${project}-\\d+`;
  const keyed = subjects.map((s) => s.trim()).filter((s) => new RegExp(k).test(s));
  if (keyed.length < 3) return undefined;
  const count = new Map<string, number>();
  for (const s of keyed) {
    for (const shape of SHAPES) {
      const m = shape.re(k).exec(s);
      if (!m) continue;
      const t = shape.template(m);
      count.set(t, (count.get(t) ?? 0) + 1);
      break;
    }
  }
  const [best, n] = [...count].sort((a, b) => b[1] - a[1])[0] ?? [];
  return best && n! >= 3 && n! / keyed.length >= 0.6 ? best : undefined;
}

/** The longest rule read from a hook, in characters. */
const MAX_PATTERN_CHARS = 300;

/**
 * True when `src` could backtrack catastrophically: a group that holds a quantifier (or an alternation) and is itself repeated with `+`, `*` or
 * `{n,}`, at any depth (`(a+)+`, `(.*a)*`, `(a|a)+`, `((a+)b)*`). The file the pattern comes from is in the checkout, so it is not trusted to be cheap.
 */
export function backtrackRisk(src: string): boolean {
  let s = src.replace(/\\./g, 'e').replace(/\[(?:[^\]\\]|\\.)*\]/g, 'c');
  const inner = /[+*\u0001]|\{\d+,\d*\}/;
  const outer = /^(?:[+*]|\{\d+,\d*\})/;
  for (let i = 0; i < 50; i++) {
    const m = /\(([^()]*)\)/.exec(s);
    if (!m) return false;
    const body = m[1]!;
    const after = s.slice(m.index + m[0].length);
    if (outer.test(after) && (inner.test(body) || body.includes('|'))) return true;
    s = `${s.slice(0, m.index)}${inner.test(body) ? '\u0001' : 'g'}${after}`;
  }
  return true; // too deep to judge: not read
}

/** the subject rule a Husky `commit-msg` hook enforces, read from its script: the `^...` regular expression assigned to a
 * variable whose name says pattern (`requiredPattern="^ABC-[0-9]+ .*$"`), the one named for the commit message first. Bash ERE classes are
 * mapped to JavaScript. `undefined` when the script has none J.O.B.S can read (the hook still runs and still decides). */
export function huskyCommitPattern(hook: string | undefined): RegExp | undefined {
  if (!hook) return undefined;
  const found: { name: string; re: RegExp }[] = [];
  for (const m of hook.matchAll(/^\s*(?:export\s+|local\s+)?([A-Za-z_][A-Za-z0-9_]*)=(["'])(\^[^"'\n]+)\2\s*$/gm)) {
    if (!/pattern|regex/i.test(m[1]!)) continue;
    const src = m[3]!
      .replace(/\[:alpha:\]/g, 'A-Za-z')
      .replace(/\[:digit:\]/g, '0-9')
      .replace(/\[:alnum:\]/g, 'A-Za-z0-9')
      .replace(/\[:upper:\]/g, 'A-Z')
      .replace(/\[:lower:\]/g, 'a-z')
      .replace(/\[:space:\]/g, '\\s');
    if (src.length > MAX_PATTERN_CHARS || backtrackRisk(src)) continue; // 2.5.0 (N9): not read; the hook still decides
    try {
      found.push({ name: m[1]!, re: new RegExp(src) });
    } catch {
      // not a pattern JavaScript reads: left to the hook
    }
  }
  // The rule for the message itself, not the version-bump or merge exceptions.
  const ranked = found.filter((f) => !/bump|merge|revert|release/i.test(f.name));
  return (ranked.find((f) => /required|commit|message|msg/i.test(f.name)) ?? ranked[0])?.re;
}

/**
 * The branch names a Husky `pre-commit` hook accepts, read the way the
 * commit-msg rule is (its `*pattern*` / `*regex*` variables, release and version-bump shapes included). Only a hook that reads the branch counts; none: `undefined`.
 */
export function huskyBranchRules(hook: string | undefined): RegExp[] | undefined {
  if (!hook || !/rev-parse\s+--abbrev-ref\s+HEAD|branch\s+--show-current|symbolic-ref/.test(hook)) return undefined;
  const found: RegExp[] = [];
  for (const m of hook.matchAll(/^\s*(?:export\s+|local\s+)?([A-Za-z_][A-Za-z0-9_]*)=(["'])(\^[^"'\n]+)\2\s*$/gm)) {
    if (!/pattern|regex/i.test(m[1]!)) continue;
    const src = m[3]!;
    if (src.length > MAX_PATTERN_CHARS || backtrackRisk(src)) continue;
    try {
      found.push(new RegExp(src));
    } catch {
      // left to the hook
    }
  }
  return found.length ? found : undefined;
}

/** A name for the ticket's branch that `rules` accept: `<type>/<KEY>-<slug>`, a fix type first when the title reads like one. */
export function fitBranchName(rules: readonly RegExp[], key: string, title: string): string | undefined {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
  const fixing = /\b(fix|bug|fail|broken|error|crash|regress)/i.test(title);
  const types = fixing ? ['bugfix', 'fix', 'hotfix', 'feature', 'feat', 'chore'] : ['feature', 'feat', 'chore', 'bugfix', 'fix', 'hotfix'];
  for (const t of types) {
    const name = `${t}/${key.toUpperCase()}${slug ? `-${slug}` : ''}`;
    if (rules.some((r) => r.test(name))) return name;
  }
  return undefined;
}

/**
 * What a rejecting commit hook is about. A hook about the branch's name or the commit message is not the code's to fix: the writer
 * cannot change either, so a writer round there only edits code at random and runs every check again. Anything else (lint, tests, a formatter): `code`.
 */
export function hookKind(output: string): 'branch' | 'message' | 'code' | 'timeout' {
  if (/^git did not finish within \d+ s and was stopped/m.test(output)) return 'timeout';
  if (/invalid branch|branch name|branch must|not allowed on this branch|should not be committing in this branch|protected branch|branches? ['"]?(main|master|develop)['"]? (are|is) protected/i.test(output)) return 'branch';
  if (/commit message|commit-msg|commitlint|subject[- ](may not|must|empty|case)|header[- ]max[- ]length|type[- ](enum|empty)|conventional commit|message (must|should|does not)/i.test(output)) return 'message';
  return 'code';
}

/** An example subject that passes `rule`, for telling an agent the rule in words (`ABC-1234 describe the change`). */
export function commitExample(rule: RegExp, key = ''): string {
  const k = key || (/[A-Z][A-Z0-9_]*/.exec(rule.source.replace(/\\./g, ''))?.[0] ?? 'ABC').concat('-1234');
  const fitted = fitCommitMessage('', k.toUpperCase(), 'describe the change', rule);
  return fitted || `${k} describe the change`;
}

/** The commit message, fitted to the repo's own rule: unchanged when it already passes (or there is no rule); otherwise the first of the usual
 * shapes (`KEY title`, `KEY: title`, `[KEY] title`, `[KEY] - title`, `feat(KEY): title`, ...) that passes; otherwise unchanged (the hook says why). */
export function fitCommitMessage(message: string, key: string, title: string, rule: RegExp | undefined): string {
  // A long title's message has a body; the rule is about the subject (the first line).
  const nl = message.indexOf('\n');
  const subject = nl < 0 ? message : message.slice(0, nl);
  const body = nl < 0 ? '' : message.slice(nl);
  if (!rule || rule.test(subject)) return message;
  const k = key.toUpperCase();
  const h = headlineOf(title);
  const shapes = [`${k} ${h}`, `${k}: ${h}`, `[${k}] ${h}`, `[${k}] - ${h}`, `${k} - ${h}`, `feat(${k}): ${h}`, `feat: ${k} ${h}`, `fix(${k}): ${h}`, `chore(${k}): ${h}`];
  for (const shape of shapes) {
    const capped = capSubject(shape);
    if (rule.test(capped)) return `${capped}${body}`;
  }
  return message;
}
