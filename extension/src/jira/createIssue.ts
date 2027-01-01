// The ONE place a Jira ticket is created. Every caller that makes a ticket (the Dev hand-off's ticket in viewers/jira.ts, the PO cockpit's
// Create in po/actions/jiraWriter.ts) goes through `createIssue`, and this is the only non-test module that calls `JiraPort.create` (a source-scanning test,
// po/create/onePath.test.ts, fails when a second one does). What it adds on top of the Jira client (which puts the provenance marker on the description and
// refuses a write with no run id):
//   - the acceptance criteria go to the site's Acceptance Criteria checklist (the Okapya checklist, one item per criterion), else its Acceptance
//     Criteria text field (never one whose name says it is retired, "Acceptance Criteria (old)"), else into the description as a section;
//     when Jira's create screen refuses that field (a 400 writes nothing) the same ticket is created again with the next of those;
//   - the Plans team (jira/team.ts): the one the caller names, else the project's (the setting, what was learned, its sister tickets);
//   - the system fields a PO ticket names (priority, labels, components) and the epic link go with the create: ONE write. A field the create screen
//     refuses is left out (again a 400 wrote nothing) and said, never silently dropped.
// `vscode`-free.

import { JiraApiError } from './errors.js';
import type { JiraCreateInput, JiraPort } from './types.js';
import { isChecklistField, isLegacyFieldName, type AcceptanceFieldResolver } from '../live/acceptanceField.js';
import { jiraWrites } from './writeFunnel.js';
import { forTicket } from '../projects/projects.js';
import { defaultTeamResolver, type ResolvedTeam, type Team, type TeamResolver } from './team.js';

/** Where a new ticket's acceptance criteria went: Jira's own Acceptance Criteria field (`checklist` when it is the Okapya checklist), or a section of the description. */
export type CriteriaPlacement = { in: 'field'; field: string; checklist?: boolean } | { in: 'description'; why: string };

/** The criteria as the description's section (the review reads it there when the site has no field). */
export function criteriaSection(criteria: readonly string[]): string {
  return `## Acceptance Criteria\n${criteria.map((c) => `- ${c.trim()}`).join('\n')}\n`;
}

export function withCriteriaSection(description: string, criteria: readonly string[]): string {
  if (criteria.length === 0) return description;
  return `${description.trimEnd()}\n\n${criteriaSection(criteria)}`;
}

/** Jira refused that one field on create (not on the Story create screen, unknown): its error body names it. */
export function refusedField(err: unknown, field: string): boolean {
  return err instanceof JiraApiError && err.status === 400 && typeof err.body.errors?.[field] === 'string';
}

export interface CreateIssueInput {
  projectKey: string;
  summary: string;
  /** The description WITHOUT the criteria. */
  description: string;
  issueType?: string;
  criteria?: readonly string[];
  meta?: JiraCreateInput['meta'];
  /** Extra custom TEXT fields by id (written like the description: Markdown becomes wiki). */
  fields?: Record<string, string>;
  /** Custom fields set to a plain value by id (the epic link: `customfield_10014: 'SHOP-9'`). */
  rawFields?: Record<string, string>;
  /** The Plans team, by id or name; null = the caller says none. Absent: the project's team (jira/team.ts), when one is known. */
  team?: string | null;
  onPlaced?: (where: CriteriaPlacement) => void;
}

export interface CreatedIssue {
  key: string;
  criteria?: CriteriaPlacement;
  /** Fields the create screen refused, left out of the ticket: "priority", "labels", "components", "the epic", "the team". */
  leftOut: string[];
  /** The team the ticket was created with, and where it came from (`source` absent: the caller named it). */
  team?: Team & Partial<Pick<ResolvedTeam, 'source' | 'from'>>;
}

/** What createIssue asks of a team resolver (jira/team.ts `TeamResolver`). */
export type TeamSource = Pick<TeamResolver, 'field' | 'forProject' | 'named'> & Partial<Pick<TeamResolver, 'learn'>>;

export interface CreateIssueDeps {
  jira: Pick<JiraPort, 'create' | 'fields'>;
  acceptance: AcceptanceFieldResolver;
  /** The team lookup. Absent: the process-wide one (jira/team.ts `defaultTeamResolver`, set at activation); null: no team is looked up. */
  team?: TeamSource | null;
}

/** Where a new ticket's criteria may go, best first: the Okapya checklist, then a text field that is not retired ("(old)", legacy). A configured field is used as given. Any failure: none. */
export async function acceptanceTargets(deps: CreateIssueDeps): Promise<{ id: string; name: string; checklist: boolean }[]> {
  try {
    const ids = await deps.acceptance.fieldIds();
    if (ids.length === 0) return [];
    const configured = deps.acceptance.isConfigured();
    const known = new Map((await deps.jira.fields().catch(() => [])).map((f) => [f.id, f]));
    const out: { id: string; name: string; checklist: boolean }[] = [];
    for (const id of ids) {
      const f = known.get(id);
      if (!f) out.push({ id, name: id, checklist: false });
      else if (isChecklistField(f)) out.push({ id, name: f.name, checklist: true });
      else if (f.type === 'string' && (configured || !isLegacyFieldName(f.name))) out.push({ id, name: f.name, checklist: false });
    }
    // one checklist and one text field at most: the second of a kind would be the same refusal again
    return [out.find((t) => t.checklist), out.find((t) => !t.checklist)].filter((t): t is { id: string; name: string; checklist: boolean } => !!t);
  } catch {
    return [];
  }
}

/** The Okapya checklist value of the criteria: one unchecked, mandatory item each, in order. */
export function checklistItems(criteria: readonly string[]): { name: string; checked: boolean; mandatory: boolean; rank: number }[] {
  return criteria.map((name, rank) => ({ name, checked: false, mandatory: true, rank }));
}

/** The team the new ticket gets, or undefined (none named, none known, no Team field); a lookup that failed is said with the ticket (`missing`). Never throws. */
async function teamFor(deps: CreateIssueDeps, input: CreateIssueInput): Promise<{ field: string; team: NonNullable<CreatedIssue['team']> } | { missing: string } | undefined> {
  if (input.team === null) return undefined;
  const source = deps.team === undefined ? defaultTeamResolver(deps.jira) : deps.team;
  if (!source) return undefined;
  try {
    const field = await source.field(true);
    if (!field) return undefined;
    const named = input.team?.trim();
    if (named) {
      const t = await source.named(named);
      return t ? { field: field.id, team: t } : { missing: `the team (no team "${named}" is in use on this Jira)` };
    }
    const t = await source.forProject(input.projectKey, true);
    return t ? { field: field.id, team: t } : undefined;
  } catch (err) {
    // the ticket is still created; what is missing on it is said
    return { missing: `the team (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** Creates ONE ticket. Throws what Jira throws when it refuses for a reason other than a field the create screen does not take. */
export async function createIssue(deps: CreateIssueDeps, input: CreateIssueInput, runId: string): Promise<CreatedIssue> {
  // Everything below (the field list, the team lookup, the create) goes to the project's own Jira instance (Alpha or Beta)
  return forTicket(input.projectKey, () => createInProject(deps, input, runId));
}

async function createInProject(deps: CreateIssueDeps, input: CreateIssueInput, runId: string): Promise<CreatedIssue> {
  const criteria = (input.criteria ?? []).map((c) => c.trim()).filter(Boolean);
  const leftOut: string[] = [];
  let meta = { ...(input.meta ?? {}) };
  let fields = { ...(input.fields ?? {}) };
  let rawFields = { ...(input.rawFields ?? {}) };
  const targets = criteria.length > 0 ? await acceptanceTargets(deps) : [];
  let inDescription = criteria.length > 0 && targets.length === 0 ? 'this Jira has no Acceptance Criteria field J.O.B.S can write' : '';
  const team = await teamFor(deps, input);
  if (team && 'missing' in team) leftOut.push(team.missing);
  let teamWrite = team && 'field' in team ? team : undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    const acField = criteria.length > 0 && inDescription === '' ? targets[0] : undefined;
    const description = criteria.length > 0 && !acField ? withCriteriaSection(input.description, criteria) : input.description;
    const extra = { ...fields, ...(acField && !acField.checklist ? { [acField.id]: criteria.map((c) => `- ${c}`).join('\n') } : {}) };
    // the checklist and the team are JSON, sent as they are (no Markdown -> wiki); Advanced Roadmaps on Data Center takes the team id as a string
    const jsonFields = { ...(acField?.checklist ? { [acField.id]: checklistItems(criteria) } : {}), ...(teamWrite ? { [teamWrite.field]: teamWrite.team.id } : {}) };
    try {
      const made = await jiraWrites(deps.jira).create(
        {
          projectKey: input.projectKey,
          summary: input.summary,
          description,
          issueType: input.issueType ?? 'Story',
          ...(Object.keys(extra).length ? { fields: extra } : {}),
          ...(Object.keys(rawFields).length ? { rawFields } : {}),
          ...(Object.keys(jsonFields).length ? { jsonFields } : {}),
          ...(Object.keys(meta).length ? { meta } : {}),
        },
        { runId },
      );
      const placement: CriteriaPlacement | undefined = criteria.length === 0 ? undefined : acField ? { in: 'field', field: acField.name, ...(acField.checklist ? { checklist: true } : {}) } : { in: 'description', why: inDescription };
      if (placement) input.onPlaced?.(placement);
      // a team the caller named is what this project's next tickets get
      if (teamWrite && input.team) await (deps.team === undefined ? defaultTeamResolver(deps.jira) : deps.team)?.learn?.(input.projectKey, teamWrite.team, made.key).catch(() => undefined);
      return { key: made.key, ...(placement ? { criteria: placement } : {}), leftOut, ...(teamWrite ? { team: teamWrite.team } : {}) };
    } catch (err) {
      // A 400 writes nothing: the same ticket again, without the one field the create screen would not take.
      if (acField && refusedField(err, acField.id)) {
        const why = `Jira would not set ${acField.name} on a new ${input.issueType ?? 'Story'} (${err instanceof JiraApiError ? err.body.errors?.[acField.id] : ''})`;
        targets.shift();
        if (targets.length === 0) inDescription = why;
        continue;
      }
      let dropped = false;
      if (teamWrite && refusedField(err, teamWrite.field)) {
        teamWrite = undefined;
        leftOut.push('the team');
        dropped = true;
      }
      for (const name of ['priority', 'labels', 'components'] as const) {
        if (meta[name] !== undefined && refusedField(err, name)) {
          const { [name]: _gone, ...rest } = meta;
          meta = rest;
          leftOut.push(name);
          dropped = true;
        }
      }
      for (const id of Object.keys(rawFields)) {
        if (refusedField(err, id)) {
          const { [id]: _gone, ...rest } = rawFields;
          rawFields = rest;
          leftOut.push('the epic');
          dropped = true;
        }
      }
      if (!dropped) throw err;
    }
  }
  throw new Error('Jira kept refusing fields of the new ticket, so nothing was created');
}
