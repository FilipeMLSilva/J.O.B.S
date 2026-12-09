// Teams that keep acceptance criteria in their own Jira field (not in the description) were reviewed against nothing:
// the description holds no "Acceptance Criteria" section. This reads that field and renders it as the section the
// reviewer looks for. Read-only.

import type { JiraField, JiraReadPort } from '../jira/types.js';

const CUSTOM_FIELD_RE = /^customfield_\d+$/;
const NAME_RE = /^acceptance\s+criteri/i;

/** Okapya "Checklist for Jira": a read-only proxy field (`...:checklistReadOnly`) mirrors another checklist for boards. */
const READ_ONLY_PROXY_PLUGIN = /:checklistreadonly$/i;
/** What the read-only proxy returns through the REST API: a pointer to the real checklist field, never criteria. */
const PROXY_VALUE = /^\s*proxy\s+to\s+checklist\b[^\n]*$/i;

/** A field that only mirrors another checklist (its value is a placeholder). */
export function isChecklistProxyField(f: Pick<JiraField, 'plugin'>): boolean {
  return !!f.plugin && READ_ONLY_PROXY_PLUGIN.test(f.plugin);
}

/** Okapya "Checklist for Jira"'s own (writable) checklist field: its value is a list of items, not text. */
const CHECKLIST_PLUGIN = /^com\.okapya\.jira\.checklist:checklist$/i;
export function isChecklistField(f: Pick<JiraField, 'plugin'>): boolean {
  return !!f.plugin && CHECKLIST_PLUGIN.test(f.plugin);
}

/** A field its name says is retired ("Acceptance Criteria (old)", "... legacy", "... deprecated"): read last, never written by J.O.B.S. */
const LEGACY_NAME = /\b(old|legacy|deprecated|obsolete|retired)\b/i;
export function isLegacyFieldName(name: string): boolean {
  return LEGACY_NAME.test(name);
}

/** The read-only proxy's placeholder value (`Proxy to Checklist <field name>`). */
export function isChecklistProxyValue(value: unknown): boolean {
  return typeof value === 'string' && PROXY_VALUE.test(value);
}

export interface ChecklistObject {
  name: string;
  checked?: boolean;
  isHeader?: boolean;
}

/** One item of a checklist plugin's REST value (Okapya: `{ name, checked, isHeader, mandatory, rank, ... }`). */
export function isChecklistObject(value: unknown): value is ChecklistObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return typeof o.name === 'string' && (typeof o.checked === 'boolean' || typeof o.isHeader === 'boolean');
}

/** Flatten a field value (plain text, wiki/markdown, Atlassian Document Format, a list, `{value}` or checklist items) to lines of text. */
export function fieldText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(fieldText).filter((s) => s.trim().length > 0).join('\n');
  if (!value || typeof value !== 'object') return '';
  if (isChecklistObject(value)) return value.isHeader ? '' : value.name;
  const node = value as { type?: unknown; text?: unknown; value?: unknown; content?: unknown };
  if (node.type === 'text' && typeof node.text === 'string') return node.text;
  if (node.type === 'hardBreak') return '\n';
  if (Array.isArray(node.content)) {
    const inline = node.type === 'paragraph' || node.type === 'heading';
    const parts = node.content.map(fieldText);
    return inline ? parts.join('') : parts.filter((s) => s.trim().length > 0).join('\n');
  }
  return typeof node.value === 'string' ? node.value : '';
}

/** The "## Acceptance Criteria" section for a field value, or '' when the field is empty. Plain lines become bullets. */
export function acceptanceSection(value: unknown): string {
  if (isChecklistProxyValue(value)) return '';
  const lines = fieldText(value)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return '';
  const bullet = /^([-*•]|\d+[.)])\s+/;
  const items = lines.map((l) => (bullet.test(l) || /^given\s/i.test(l) ? l : `- ${l}`));
  return `## Acceptance Criteria\n${items.join('\n')}`;
}

/** The description with the field's criteria appended; unchanged when the field has none. */
export function withAcceptance(description: string, value: unknown): string {
  const section = acceptanceSection(value);
  if (!section) return description;
  return description.trim().length > 0 ? `${description.trimEnd()}\n\n${section}` : section;
}

/** Reads a field by id; `jobs.jira.acceptanceCriteriaField` may also be its name, and with nothing set the field named
 * "Acceptance Criteria" is looked up once in the site's field list (`GET /rest/api/2/field`, remembered by the client). Best
 * effort: any failure means no field. */
export class AcceptanceFieldResolver {
  /** Per Jira instance (Alpha and Beta have different field ids), keyed by its address; one key when the port has none. */
  private readonly found = new Map<string, string[]>();

  constructor(
    private readonly jira: Pick<JiraReadPort, 'fields'> & Partial<Pick<JiraReadPort, 'baseUrl'>>,
    private readonly configured: () => string | undefined,
  ) {}

  /** `jobs.jira.acceptanceCriteriaField` names a field: it is used as given, even a retired one. */
  isConfigured(): boolean {
    return !!this.configured()?.trim();
  }

  async fieldId(): Promise<string | undefined> {
    return (await this.fieldIds())[0];
  }

  /** Every candidate field, best first: a site can have several "Acceptance Criteria ..." fields, some of them empty. */
  async fieldIds(): Promise<string[]> {
    const setting = this.configured()?.trim();
    if (setting && CUSTOM_FIELD_RE.test(setting)) return [setting];
    const instance = this.instance();
    const cached = this.found.get(instance);
    if (cached && !setting) return cached;
    try {
      const ids = pickFieldIds(await this.jira.fields(), setting);
      if (ids.length > 0 && !setting) this.found.set(instance, ids);
      return ids;
    } catch {
      return [];
    }
  }

  private instance(): string {
    try {
      return this.jira.baseUrl?.() ?? '';
    } catch {
      return '';
    }
  }

  /** The `fields` argument for the issue read, plus the field ids read (best first; `id` is the first). */
  async fieldsFor(...names: string[]): Promise<{ fields: string[]; id: string | undefined; ids: string[] }> {
    const ids = await this.fieldIds();
    return { fields: [...names, ...ids], id: ids[0], ids };
  }
}

/** A configured name gives only the fields of that name. With nothing set: the Okapya checklist field first (where the site keeps its
 * criteria now), then the exact "Acceptance Criteria", then every other "Acceptance Criteria ..." field in the site's order, and a field whose name
 * says it is retired ("Acceptance Criteria (old)") last. A read-only checklist proxy is never a candidate. */
export function pickFieldIds(list: readonly JiraField[], setting: string | undefined): string[] {
  const wanted = (setting || 'acceptance criteria').toLowerCase();
  const fields = list.filter((f) => CUSTOM_FIELD_RE.test(f.id) && f.name && !isChecklistProxyField(f));
  const exact = fields.filter((f) => f.name.trim().toLowerCase() === wanted);
  if (setting && exact.length > 0) return exact.map((f) => f.id);
  const prefix = fields.filter((f) => NAME_RE.test(f.name.trim()) && !exact.includes(f));
  const rank = (f: JiraField): number => (isLegacyFieldName(f.name) ? 3 : isChecklistField(f) ? 0 : exact.includes(f) ? 1 : 2);
  return [...exact, ...prefix]
    .map((f, n) => ({ f, n }))
    .sort((a, b) => rank(a.f) - rank(b.f) || a.n - b.n)
    .map((x) => x.f.id);
}
