// A JQL builder. Pure.
// Ported from ankitpokhrel/jira-cli pkg/jql/jql.go (Copyright (c) 2022 Ankit Pokhrel, MIT: see THIRD-PARTY-NOTICES). Same methods and
// the same output, with Go's %q (a quoted, escaped string) as JSON.stringify, and top-level filters joined with AND. Added: `quote` and `text`, so a search
// phrase typed by a person can never break out of its quotes.

/** A value as a JQL string literal (escapes quotes, backslashes and control characters). */
export function quote(value: string): string {
  return JSON.stringify(value);
}

const PROJECT_FILTER_RE = /((project)\s*?={0,1}\b)[^'.']/i;

/** True when the raw JQL already filters by project (jira-cli `hasProjectFilter`). */
export function hasProjectFilter(jql: string): boolean {
  return PROJECT_FILTER_RE.test(jql);
}

export class Jql {
  private filters: string[];
  private order = '';

  constructor(project: string) {
    this.filters = [`project=${quote(project)}`];
  }

  /** `issue IN issueHistory()` */
  history(): this {
    this.filters.push('issue IN issueHistory()');
    return this;
  }

  /** `issue IN watchedIssues()` */
  watching(): this {
    this.filters.push('issue IN watchedIssues()');
    return this;
  }

  /** `x` means IS EMPTY, `~x` IS NOT EMPTY, `~value` is "not equal", anything else is "equal". */
  filterBy(field: string, value: string): this {
    if (field && value) {
      if (value === 'x') this.filters.push(`${field} IS EMPTY`);
      else if (value.startsWith('~')) {
        const rest = value.slice(1);
        this.filters.push(rest === 'x' ? `${field} IS NOT EMPTY` : `${field}!=${quote(rest.replace(/^ +/, ''))}`);
      } else this.filters.push(`${field}=${quote(value)}`);
    }
    return this;
  }

  gt(field: string, value: string, wrap: boolean): this {
    return this.compare('>', field, value, wrap);
  }

  gte(field: string, value: string, wrap: boolean): this {
    return this.compare('>=', field, value, wrap);
  }

  lt(field: string, value: string, wrap: boolean): this {
    return this.compare('<', field, value, wrap);
  }

  private compare(op: string, field: string, value: string, wrap: boolean): this {
    if (field && value) this.filters.push(`${field}${op}${wrap ? quote(value) : value}`);
    return this;
  }

  in(field: string, ...values: string[]): this {
    if (field && values.length > 0) this.filters.push(`${field} IN (${values.map(quote).join(', ')})`);
    return this;
  }

  notIn(field: string, ...values: string[]): this {
    if (field && values.length > 0) this.filters.push(`${field} NOT IN (${values.map(quote).join(', ')})`);
    return this;
  }

  /** `text ~ "<phrase>"`, escaped. */
  text(phrase: string): this {
    if (phrase.trim()) this.filters.push(`text ~ ${quote(phrase.trim())}`);
    return this;
  }

  orderBy(field: string, dir: 'ASC' | 'DESC'): this {
    this.order = `ORDER BY ${field} ${dir}`;
    return this;
  }

  and(group: () => void): this {
    group();
    this.merge('AND');
    return this;
  }

  or(group: () => void): this {
    group();
    this.merge('OR');
    return this;
  }

  /** Adds raw JQL; when it names a project itself, the builder's own project filter is dropped. */
  raw(query: string): this {
    const q = query.trim();
    if (!q) return this;
    if (hasProjectFilter(q)) this.filters = this.filters.slice(1);
    this.filters.push(q);
    return this;
  }

  toString(): string {
    const q = this.filters.join(' AND '); // jira-cli joins with a space and relies on and()/or() having merged; AND is the safe default
    return this.order ? `${q} ${this.order}` : q;
  }

  private merge(separator: 'AND' | 'OR'): void {
    const merged = this.filters.join(` ${separator} `);
    if (merged) this.filters = [merged];
  }
}
