// Where a ticket keeps its acceptance criteria (ACCs), and how sure we are. Pure and `vscode`-free.
//
// The chain, strongest first. Each result carries its SOURCE and a CONFIDENCE so the reader knows how much to trust it:
//   1. field        the custom field found through `GET /rest/api/2/field` (the site's own "Acceptance Criteria")
//   2. description  a heading in the description (`h2. Acceptance Criteria`, `*Acceptance Criteria*`, `## Acceptance criteria`),
//                   up to the next heading
//   3. checklist    a checklist plugin's field, or `[ ]` / `[x]` items in the description
//   4. deduced      the summary-role model reads the story and PROPOSES criteria (shown as "proposed", never as the ticket's own)
//   5. code         the model again, with the code and the ticket's intent (branch, linked work, parent): the lowest confidence
// Rungs 1-3 are deterministic and free (`extractDeterministic`). Rungs 4-5 spend a model request, so they run only when asked
// (`extractAcceptance` with `deduce: true`). The chain stops at the first rung that finds something.
//
// Patterns follow `the design notes` section 4. The reader of a field value is wiki markup (Data
// Center), plain lines or Atlassian Document Format; the description arrives already as Markdown (`jira/wikiToMarkdown.ts`).

import { createHash } from 'node:crypto';
import { fieldText, isChecklistField, isChecklistObject, isChecklistProxyField, isChecklistProxyValue, isLegacyFieldName } from '../live/acceptanceField.js';
import { wikiToMarkdown } from '../jira/wikiToMarkdown.js';
import type { JiraField } from '../jira/types.js';

export type AccSource = 'field' | 'description' | 'checklist' | 'deduced' | 'code';

export interface AccItem {
  /** Stable: a hash of the text, so the same criterion keeps its id across reads (a test plan line points at it). */
  id: string;
  text: string;
  /** A checklist or `(/)` mark said it is done. Absent when the source has no such mark. */
  done?: boolean;
}

export interface AccTried {
  source: AccSource;
  /** How many items that rung found (0 = tried, nothing there; the rung was skipped when it is not listed). */
  found: number;
  /** The field name or heading used. */
  via?: string;
}

export interface AccResult {
  /** `none`: no rung found anything. */
  source: AccSource | 'none';
  /** 0 to 1. */
  confidence: number;
  items: AccItem[];
  /** The field name (`field`, `checklist`) or the heading text (`description`) the items came from. */
  via?: string;
  /** Rungs looked at, in order. */
  tried: AccTried[];
  /** True when rungs 4-5 could have run but were not asked for. */
  canDeduce: boolean;
  /** The person confirmed these deduced / code-inferred items (the checker uses them only then). */
  confirmed?: boolean;
}

export const CONFIDENCE: Readonly<Record<AccSource, number>> = { field: 0.95, description: 0.85, checklist: 0.7, deduced: 0.4, code: 0.25 };

export type ConfidenceLevel = 'high' | 'medium' | 'low';
export const confidenceLevel = (c: number): ConfidenceLevel => (c >= 0.8 ? 'high' : c >= 0.5 ? 'medium' : 'low');

const MAX_ITEMS = 60;
const MAX_ITEM_CHARS = 600;

// --- Item ids and the line reader -------------------------------------------------------------------------------------------

export function accId(text: string): string {
  return createHash('sha1').update(text.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 8);
}

/** A criterion as its row shows it: what the field holds without its marks. */
export const criterionText = (s: string): string => clean(s);

/** Ids stay unique inside one list even when two criteria read the same. */
function withIds(texts: readonly { text: string; done?: boolean }[]): AccItem[] {
  const seen = new Map<string, number>();
  const out: AccItem[] = [];
  for (const t of texts.slice(0, MAX_ITEMS)) {
    const text = t.text.length > MAX_ITEM_CHARS ? `${t.text.slice(0, MAX_ITEM_CHARS - 1)}…` : t.text;
    const base = accId(text);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({ id: n === 1 ? base : `${base}-${n}`, text, ...(t.done !== undefined ? { done: t.done } : {}) });
  }
  return out;
}

const BULLET = /^(\s*)(?:[-*+•]|\d+[.)]|\(\d+\))\s+(.*)$/;
const CHECKBOX = /^\[( |x|X|\/)?\]\s*(.*)$/;
/** Jira wiki status icons used as ticks: (/) done, (x) failed, (on) (off). */
const WIKI_TICK = /^\((\/|x|on|off|!|\?|i|y|n)\)\s*/i;
const GHERKIN_START = /^(scenario outline|scenario|example|background)\s*\d*\s*:/i;
const GHERKIN_STEP = /^(given|when|then|and|but)\b/i;
const MD_HEADING = /^#{1,6}\s/;
const WIKI_HEADING = /^h[1-6]\.\s/i;
const TABLE_RULE = /^\|?\s*:?-{2,}/;

function clean(text: string): string {
  return text
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Criteria from lines of Markdown or plain text: bullets, numbers, checkboxes and Given/When/Then groups. */
export function parseCriteriaLines(markdown: string): AccItem[] {
  const raw: { text: string; done?: boolean; gherkin?: boolean; steps?: number }[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (line.trim() === '' || MD_HEADING.test(line.trim()) || WIKI_HEADING.test(line.trim()) || TABLE_RULE.test(line.trim()) || /^[-*_]{3,}$/.test(line.trim())) continue;
    const bullet = BULLET.exec(line);
    let body = (bullet ? bullet[2]! : line).trim();
    const indented = !bullet && /^\s{2,}\S/.test(line);
    let done: boolean | undefined;
    const box = CHECKBOX.exec(body);
    if (box) {
      done = box[1] === 'x' || box[1] === 'X' || box[1] === '/';
      body = box[2]!.trim();
    }
    const tick = WIKI_TICK.exec(body);
    if (tick) {
      if (/^(\/|on|y)$/i.test(tick[1]!)) done = true;
      else if (/^(x|off|n)$/i.test(tick[1]!)) done = false;
      body = body.slice(tick[0].length).trim();
    }
    body = clean(body);
    if (!body) continue;
    const last = raw[raw.length - 1];
    if (GHERKIN_START.test(body)) {
      raw.push({ text: body, gherkin: true, steps: 0, ...(done !== undefined ? { done } : {}) });
    } else if (GHERKIN_STEP.test(body)) {
      // A Given opens a new scenario unless the scenario above is only its title; When/Then/And/But continue the group.
      if (last?.gherkin && !(/^given\b/i.test(body) && (last.steps ?? 0) > 0)) {
        last.text = `${last.text}
${body}`;
        last.steps = (last.steps ?? 0) + 1;
      } else raw.push({ text: body, gherkin: true, steps: 1, ...(done !== undefined ? { done } : {}) });
    } else if (indented && last && !last.gherkin) {
      last.text = `${last.text} ${body}`; // a wrapped line of the bullet above
    } else raw.push({ text: body, ...(done !== undefined ? { done } : {}) });
  }
  return withIds(raw.map(({ text, done }) => ({ text, ...(done !== undefined ? { done } : {}) })));
}

// --- Rung 1: the field ----------------------------------------------------------------------------------------------------

/** A checklist plugin's REST value (a list of `{ name, checked, isHeader }`) as items; `undefined` when the value is not one. */
function checklistObjects(value: unknown): AccItem[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isChecklistObject)) return undefined;
  return withIds(
    value
      .filter((o) => !o.isHeader)
      .map((o) => ({ text: clean(o.name), ...(typeof o.checked === 'boolean' ? { done: o.checked } : {}) }))
      .filter((o) => o.text),
  );
}

/** A field value (wiki markup, plain lines, a list, Atlassian Document Format or checklist items) as criteria. */
export function parseFieldValue(value: unknown): AccItem[] {
  if (isChecklistProxyValue(value)) return [];
  const objects = checklistObjects(value);
  if (objects) return objects;
  const text = fieldText(value);
  if (!text.trim()) return [];
  // Data Center stores wiki markup: `*` and `#` list items would read as bold and as headings in Markdown.
  if (typeof value !== 'string' && !Array.isArray(value)) return parseCriteriaLines(text);
  // wikiToMarkdown reads `[x]` as a link (`[](x)`), so the checkbox marks go in as the wiki ticks it leaves alone.
  const marked = text.replace(/^(\s*(?:[-*#]+\s+)?)\[( |x|X|\/)?\]/gm, (_m, lead: string, mark: string | undefined) => `${lead}${mark === 'x' || mark === 'X' || mark === '/' ? '(/)' : '(off)'}`);
  return parseCriteriaLines(wikiToMarkdown(marked));
}

const ACC_NAME = /^acceptance\s+criteri(?:a|on)\b/i;
const ACC_LOOSE = /acceptance\s+criteri|^acs?$|^a\/c$|definition of done|^dod$/i;
const CHECKLIST_NAME = /check\s*list/i;

export interface FieldChoice {
  /** Best first. */
  acceptance: JiraField[];
  checklist: JiraField[];
  /** More than one acceptance field matched with the same strength: the wizard asks once. */
  ambiguous: boolean;
}

function accRank(f: JiraField): number {
  const n = f.name.trim();
  let r = ACC_NAME.test(n) ? 0 : ACC_LOOSE.test(n) ? 2 : 9;
  if (r === 9) return r;
  // The Okapya checklist is where the site keeps its criteria now (J.O.B.S writes there); a field named "(old)" / legacy is read last
  if (isLegacyFieldName(n)) return r + 5;
  if (isChecklistField(f)) return r - 1;
  if (f.type && f.type !== 'string') r += 1; // a text field beats a picker or a number
  return r;
}

/** From the site's field list: the custom fields that are acceptance criteria, and the checklist plugins' fields. */
export function discoverFields(list: readonly JiraField[], configured?: string): FieldChoice {
  const custom = list.filter((f) => /^customfield_\d+$/.test(f.id) && f.name && !isChecklistProxyField(f));
  const setting = configured?.trim();
  if (setting) {
    const wanted = setting.toLowerCase();
    const hit = custom.filter((f) => f.id.toLowerCase() === wanted || f.name.trim().toLowerCase() === wanted);
    if (hit.length > 0) return { acceptance: hit, checklist: custom.filter((f) => CHECKLIST_NAME.test(f.name)), ambiguous: false };
    if (/^customfield_\d+$/i.test(setting)) return { acceptance: [{ id: setting, name: setting, custom: true }], checklist: custom.filter((f) => CHECKLIST_NAME.test(f.name)), ambiguous: false };
  }
  const acceptance = custom
    .map((f) => ({ f, r: accRank(f) }))
    .filter((x) => x.r < 9)
    .sort((a, b) => a.r - b.r || a.f.id.localeCompare(b.f.id));
  const best = acceptance[0]?.r;
  return {
    acceptance: acceptance.map((x) => x.f),
    checklist: custom.filter((f) => CHECKLIST_NAME.test(f.name) && accRank(f) === 9),
    ambiguous: acceptance.filter((x) => x.r === best).length > 1,
  };
}

// --- Rung 2: the description heading ----------------------------------------------------------------------------------------

const HEADING_NAME = /^(acceptance\s+criteri(?:a|on)|acceptance\s+tests?|definition\s+of\s+done|dod|acs?|a\/c)$/i;
const STRONG_NAME = /^acceptance\s+criteri(?:a|on)$/i;

/** What a heading line says, or `undefined` when the line is not a heading. `bold` marks a heading written as a bold line. */
function headingOf(line: string): { text: string; kind: 'hash' | 'wiki' | 'bold' | 'plain' } | undefined {
  const t = line.trim();
  if (!t) return undefined;
  let m = /^#{1,6}\s+(.*)$/.exec(t);
  if (m) return { text: stripMarks(m[1]!), kind: 'hash' };
  m = /^h[1-6]\.\s*(.*)$/i.exec(t);
  if (m) return { text: stripMarks(m[1]!), kind: 'wiki' };
  m = /^(\*\*|__|\*)(.+?)\1\s*:?\s*$/.exec(t);
  if (m && !/^[-*+]\s/.test(t) && !m[2]!.includes(m[1]!)) return { text: stripMarks(m[2]!), kind: 'bold' };
  m = /^([A-Za-z][A-Za-z /]{1,40}):\s*$/.exec(t);
  if (m) return { text: m[1]!.trim(), kind: 'plain' };
  return undefined;
}

function stripMarks(s: string): string {
  return s.replace(/[*_`:]/g, '').replace(/\s+/g, ' ').trim();
}

export interface DescriptionSection {
  heading: string;
  lines: string[];
}

/** The acceptance criteria section of a description: the lines after the heading, up to the next heading. */
export function findDescriptionSection(description: string): DescriptionSection | undefined {
  const lines = description.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const h = headingOf(lines[i]!);
    if (!h) continue;
    // A plain "Notes:" line is only a heading to stop at; as a START it must be the full name (so "AC:" prose is not a section).
    const startsHere = h.kind === 'plain' ? STRONG_NAME.test(h.text) : HEADING_NAME.test(h.text);
    if (!startsHere) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = headingOf(lines[j]!);
      if (next && (next.kind !== 'plain' || !(GHERKIN_STEP.test(next.text) || /^(scenario|example|background)/i.test(next.text)))) break;
      if (/^[-_*]{3,}\s*$/.test(lines[j]!.trim())) break;
      body.push(lines[j]!);
    }
    return { heading: h.text, lines: body };
  }
  return undefined;
}

// --- Rung 3: a checklist ----------------------------------------------------------------------------------------------------

/** A checklist plugin's text: `- item`, `+ done`, `x done`, `~ skipped`, `[ ]`, `[x]`; `# header` lines are group titles, not items. */
export function parseChecklist(value: unknown): AccItem[] {
  if (isChecklistProxyValue(value)) return [];
  const objects = checklistObjects(value);
  if (objects) return objects;
  const text = fieldText(value);
  const out: { text: string; done?: boolean }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || /^#{1,6}\s/.test(t) || /^h[1-6]\.\s/i.test(t)) continue;
    let done: boolean | undefined;
    let body = t.replace(/^[-*•]\s+/, '');
    const plugin = /^([+xX~?])\s+(.*)$/.exec(body);
    if (plugin) {
      done = plugin[1] === '+' || plugin[1] === 'x' || plugin[1] === 'X';
      body = plugin[2]!;
    }
    const box = CHECKBOX.exec(body);
    if (box) {
      done = box[1] === 'x' || box[1] === 'X' || box[1] === '/';
      body = box[2]!;
    }
    body = clean(body.replace(WIKI_TICK, ''));
    if (body) out.push({ text: body, ...(done !== undefined ? { done } : {}) });
  }
  return withIds(out);
}

/** `- [ ] item` / `- [x] item` lines anywhere in a description. */
export function descriptionChecklist(description: string): AccItem[] {
  const lines = description.split(/\r?\n/).filter((l) => /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX/]\]\s*\S/.test(l));
  return lines.length === 0 ? [] : parseCriteriaLines(lines.join('\n'));
}

// --- The chain --------------------------------------------------------------------------------------------------------------

export interface FieldValue {
  id: string;
  name: string;
  value: unknown;
}

export interface AccInput {
  summary: string;
  /** Markdown (the Jira client converts the wiki). */
  description: string;
  /** Acceptance criteria fields, best first, with the ticket's value. */
  fields?: readonly FieldValue[];
  checklists?: readonly FieldValue[];
}

const result = (source: AccSource | 'none', items: AccItem[], tried: AccTried[], extra: { via?: string; canDeduce: boolean }): AccResult => ({
  source,
  confidence: source === 'none' ? 0 : CONFIDENCE[source],
  items,
  ...(extra.via ? { via: extra.via } : {}),
  tried,
  canDeduce: extra.canDeduce,
});

/** Rungs 1-3. Free and deterministic: the first rung with items wins. */
export function extractDeterministic(input: AccInput): AccResult {
  const tried: AccTried[] = [];
  for (const f of input.fields ?? []) {
    const items = parseFieldValue(f.value);
    tried.push({ source: 'field', found: items.length, via: f.name });
    if (items.length > 0) return result('field', items, tried, { via: f.name, canDeduce: false });
  }
  const section = findDescriptionSection(input.description);
  if (section) {
    const items = parseCriteriaLines(section.lines.join('\n'));
    tried.push({ source: 'description', found: items.length, via: section.heading });
    if (items.length > 0) return result('description', items, tried, { via: section.heading, canDeduce: false });
  } else tried.push({ source: 'description', found: 0 });
  for (const f of input.checklists ?? []) {
    const items = parseChecklist(f.value);
    tried.push({ source: 'checklist', found: items.length, via: f.name });
    if (items.length > 0) return result('checklist', items, tried, { via: f.name, canDeduce: false });
  }
  const inline = descriptionChecklist(input.description);
  if (inline.length > 0) {
    tried.push({ source: 'checklist', found: inline.length, via: 'checklist in the description' });
    return result('checklist', inline, tried, { via: 'checklist in the description', canDeduce: false });
  }
  return result('none', [], tried, { canDeduce: input.summary.trim().length > 0 || input.description.trim().length > 0 });
}

/** The model asked to propose criteria. `undefined` = it could not answer (no model, refused, budget). */
export interface AccDeducer {
  deduce(request: { summary: string; description: string; /** Code and intent context for rung 5; empty for rung 4. */ context: string }): Promise<string[] | undefined>;
}

/** What the code and the ticket's intent say (a branch name, linked work, the parent epic, a diff summary). Empty = nothing to go on. */
export interface CodeIntentSource {
  context(): Promise<string>;
}

export interface ExtractOptions {
  /** Run rungs 4-5 (a model request each). Off by default. */
  deduce?: boolean;
}

/** The whole chain. Rungs 4-5 only when `deduce` is true and the ports are given; a rung that fails is recorded and skipped. */
export async function extractAcceptance(input: AccInput, ports: { deducer?: AccDeducer; code?: CodeIntentSource } = {}, options: ExtractOptions = {}): Promise<AccResult> {
  const base = extractDeterministic(input);
  if (base.source !== 'none' || !options.deduce || !ports.deducer) return base;
  const tried = [...base.tried];
  const story = { summary: input.summary, description: input.description };
  try {
    const lines = await ports.deducer.deduce({ ...story, context: '' });
    const items = withIds((lines ?? []).map((text) => ({ text })));
    tried.push({ source: 'deduced', found: items.length });
    if (items.length > 0) return result('deduced', items, tried, { via: 'the summary model', canDeduce: false });
  } catch {
    tried.push({ source: 'deduced', found: 0 });
  }
  if (ports.code) {
    try {
      const context = (await ports.code.context()).trim();
      if (context) {
        const lines = await ports.deducer.deduce({ ...story, context });
        const items = withIds((lines ?? []).map((text) => ({ text })));
        tried.push({ source: 'code', found: items.length });
        if (items.length > 0) return result('code', items, tried, { via: 'the code and the ticket', canDeduce: false });
      }
    } catch {
      tried.push({ source: 'code', found: 0 });
    }
  }
  return result('none', [], tried, { canDeduce: false });
}

// --- Reading a model's proposal -----------------------------------------------------------------------------------------------

/** The lines of a model's answer: `{"criteria": [...]}`, or bullets. Capped, de-duplicated, one line each. */
export function parseDeducedCriteria(text: string, jsonObject: (t: string) => unknown): string[] {
  let lines: unknown[] = [];
  const parsed = jsonObject(text) as { criteria?: unknown } | undefined;
  if (parsed && Array.isArray(parsed.criteria)) lines = parsed.criteria;
  else {
    lines = text
      .split(/\r?\n/)
      .map((l) => BULLET.exec(l)?.[2] ?? '')
      .filter(Boolean);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of lines) {
    if (typeof l !== 'string') continue;
    const t = l.replace(/\s+/g, ' ').trim();
    const key = t.toLowerCase();
    if (t.length < 4 || seen.has(key)) continue;
    seen.add(key);
    out.push(t.length > 240 ? `${t.slice(0, 239)}…` : t);
    if (out.length >= 8) break;
  }
  return out;
}

// --- Source tags (what the Criteria tab and the story show) --------------------------------------------------------------------

export type AccTrust = 'ticket' | 'proposed' | 'inferred';

export interface SourceTag {
  source: AccSource;
  /** Short chip text. */
  label: string;
  /** One sentence for the tooltip and the Criteria tab. */
  detail: string;
  trust: AccTrust;
}

export function sourceTag(source: AccSource, via?: string): SourceTag {
  switch (source) {
    case 'field':
      return { source, label: via ? `Field: ${via}` : 'Ticket field', detail: `Read from the ticket's ${via ? `"${via}" ` : ''}field.`, trust: 'ticket' };
    case 'description':
      return { source, label: 'Description', detail: `Read from the "${via ?? 'Acceptance Criteria'}" section of the description.`, trust: 'ticket' };
    case 'checklist':
      return { source, label: 'Checklist', detail: `Read from ${via ?? "the ticket's checklist"}.`, trust: 'ticket' };
    case 'deduced':
      return { source, label: 'Proposed by AI', detail: 'The ticket has none written down. These are proposed from the description; confirm them before relying on them.', trust: 'proposed' };
    case 'code':
      return { source, label: 'Inferred from the code', detail: 'The ticket has none written down. These are inferred from the code and what the ticket is about: the lowest confidence, never the ticket\'s own.', trust: 'inferred' };
  }
}
