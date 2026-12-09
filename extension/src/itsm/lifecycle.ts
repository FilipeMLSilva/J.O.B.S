// The ITSM lifecycle. An ITSM ticket works like development (TODO-2.4.0.md, "ITSM lifecycle"):
//
//   Triage (J.O.B.S Dev, ITSM chat) ends by recording it               -> the row reads "Needs routing" (`recordTriage`)
//   Routing card: defect / reassign / answer, then resolve / other    -> each option opens its own consent card (`route`); Answer is two steps
//   Defect: a Jira ticket in the mapped project, In Progress, mine,   -> `createDefect`; linked both ways in itsm/links.ts; "Needs start" until Start
//           an ITSM work note naming its key
//   Progress posts at fix ready, PR opened, merged                    -> `milestone`: a short work note, consented unless autonomous
//   On merge: the What-and-Why report is drafted                      -> `onMerged`: the row reads "Needs approval"
//   Approval: resolution notes resolve the ITSM ticket; a comment      -> `publish`: both verified
//             closes the Jira ticket through the existing lifecycle
//
// Rules held here (each has a test that fails on a broken version, itsm/lifecycle.test.ts):
//   - every ServiceNow and Jira write is a consent card (itsm/actions.ts `propose`) unless the person set that step to autonomous, and is VERIFIED:
//     the ServiceNow client checks `sys_mod_count` and the fields it sent; Jira's ticket, its status and its assignee are read back here;
//   - every written text carries the provenance marker (the clients add it) and never spend or budget (itsm/spendGuard.ts, again in markWrite);
//   - a half-done step is recorded (the link is written as soon as the Jira ticket exists) so a retry resumes instead of duplicating;
//   - the report is never published without the person's approval; the ITSM ticket is resolved once even when the Jira half needs a retry.
// Free of `vscode`: every port is injected.

import type { JiraPort } from '../jira/types.js';
import { createIssue } from '../jira/createIssue.js';
import { statusLevel, type IssueStatus, type StepOutcome, type TicketLifecycle } from '../jira/lifecycle.js';
import { AcceptanceFieldResolver } from '../live/acceptanceField.js';
import type { SnowChoice } from '../servicenow/types.js';
import type { ItsmActions, ItsmOutcome, ItsmTarget, ItsmWriteClient } from './actions.js';
import { gatherContext, type ItsmContext, type ItsmContextClient } from './context.js';
import type { ItsmChange } from './diff.js';
import type { ItsmLinks } from './links.js';
import { looksLikeRepro, rankRoutes, routingDecision, type RouteId, type RouteOption } from './routing.js';
import { assertNoSpend } from './spendGuard.js';
import type { ItsmReport, ItsmTriage } from './types.js';
import type { ItsmRecord } from './types.js';
import type { FocusDecision } from '../cockpit/focus.js';
import { jiraWrites } from '../jira/writeFunnel.js';

export type LifecycleStepName = 'defect' | 'reassign' | 'answer' | 'progress' | 'publish';
export type Milestone = 'fix-ready' | 'pr-opened' | 'merged';
/** What the person reads of a milestone in the Activity line of "Don't post". */
const MILESTONE_WORD: Readonly<Record<Milestone, string>> = { 'fix-ready': 'fix ready', 'pr-opened': 'PR opened', merged: 'merged' };
export type ItsmLifecycleClient = ItsmWriteClient & ItsmContextClient;

export interface PrFacts {
  repo: string;
  number: number;
  url?: string;
  title: string;
  sha?: string;
  branch?: string;
}

/** What the report's Fix and Tests sections are made of, beyond the PR itself. Optional: the report says what is not known instead of inventing it. */
export interface ReportFacts {
  /** What the change does, in a sentence or two. */
  fix?: string;
  /** The checks that ran (validation, tests, checks), one line each. */
  tests?: string[];
  files?: string[];
}

export interface ItsmLifecyclePorts {
  actions: ItsmActions;
  links: ItsmLinks;
  activity(c: ItsmChange): void;
  snow(): ItsmLifecycleClient | undefined;
  jira(): JiraPort | undefined;
  jiraLife(): TicketLifecycle | undefined;
  /** `jobs.itsm.mapping`: assignment group to { project, repos }. */
  mapping(): Record<string, { project?: string; repos?: string[] }>;
  /** Asks once which Jira project a group's defects go to; undefined when the person gives none. */
  askProject(group: string): Promise<string | undefined>;
  saveMapping(group: string, project: string): void | Promise<void>;
  /** `jobs.itsm.defectIssueType`: the Jira issue type a defect is created as (empty or absent: `Bug`). */
  defectIssueType?(): string | undefined;
  /** The names of the groups a ticket can be reassigned to (the person's own, the mapped, the suggested). */
  groups(): string[];
  recordOf(number: string): ItsmRecord | undefined;
  /** The description and journal text of a ticket, for the evidence (empty when not read yet). */
  detailText(number: string): string;
  /** The steps the person switched to autonomous (2.5.0's Agents screen); none by default: every write asks. */
  autonomous?(step: LifecycleStepName): boolean;
  /** Free text into the chat "ITSM - <number>" (focuses it, or opens it with the context). */
  sendToChat(number: string, text: string): Promise<{ ok: boolean; message?: string }>;
  facts?(jiraKey: string, pr: PrFacts): Promise<ReportFacts>;
  runId(): string;
  now(): number;
  trace(line: string): void;
  changed(): void;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const snippet = (s: string, n = 90): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const DEFAULT_CODE: SnowChoice = { value: 'Solved (Permanently)', label: 'Solved (Permanently)' };

// ---------------------------------------------------------------------------------------------------------------------- the texts (pure)

/** The description of the Jira ticket made for a defect: the ITSM number and a link back, the summary, the impact, the reproduction from the journal. */
export function defectDescription(ctx: ItsmContext, triage?: ItsmTriage): string {
  const lines: string[] = [];
  lines.push(`ITSM ticket: ${ctx.number}${ctx.url ? ` (${ctx.url})` : ''}`);
  lines.push(`Class: ${ctx.className} · State: ${ctx.state.label || ctx.state.value}${ctx.group ? ` · Group: ${ctx.group}` : ''}${ctx.caller ? ` · Caller: ${ctx.caller}` : ''}`);
  lines.push('');
  lines.push('## Summary');
  lines.push(ctx.shortDescription);
  lines.push('');
  lines.push('## Impact');
  const impact = [ctx.priority && `Priority: ${ctx.priority}`, ctx.impact && `Impact: ${ctx.impact}`, ctx.urgency && `Urgency: ${ctx.urgency}`, ctx.service && `Service: ${ctx.service}`, ctx.ci && `Configuration item: ${ctx.ci}`].filter(Boolean) as string[];
  lines.push(impact.length ? impact.map((x) => `- ${x}`).join('\n') : '- Not stated on the ITSM ticket.');
  const sla = ctx.sla.filter((s) => s.stage !== 'achieved' && s.stage !== 'cancelled')[0];
  if (sla) lines.push(`- SLA: ${sla.name}, ${Math.round(sla.percentage)}% of the clock used${sla.breached ? ' (breached)' : ''}`);
  if (triage?.cause) {
    lines.push('');
    lines.push('## Cause found in triage');
    lines.push(triage.cause);
  }
  lines.push('');
  lines.push('## Reproduction and notes (from the ITSM journal)');
  const entries = [...ctx.journal].reverse();
  if (entries.length === 0) lines.push('The journal has no entries yet.');
  for (const e of entries) lines.push(`- ${e.at} UTC, ${e.by || 'someone'}${e.field === 'work_notes' ? ' (work note)' : ''}: ${snippet(e.text, 400)}`);
  if (ctx.description.trim()) {
    lines.push('');
    lines.push('## Description on the ITSM ticket');
    lines.push(ctx.description.trim().slice(0, 2500));
  }
  return lines.join('\n');
}

export function progressText(kind: Milestone, key: string, pr?: Partial<Pick<PrFacts, 'url' | 'title' | 'branch'>>): string {
  switch (kind) {
    case 'fix-ready':
      return `Progress: a fix for this ticket is ready${pr?.branch ? ` on branch ${pr.branch}` : ''} (${key}). A pull request follows.`;
    case 'pr-opened':
      return `Progress: a pull request is open for ${key}${pr?.url ? `: ${pr.url}` : ''}${pr?.title ? ` (${pr.title})` : ''}. It is being reviewed.`;
    case 'merged':
      return `Progress: the pull request for ${key} was merged${pr?.url ? `: ${pr.url}` : ''}. A report of what was done and why follows for approval.`;
  }
}

/** The What-and-Why report, in the lab's report style (the field patches WHAT-AND-WHY.md): a title, who it is for, a table of the references, then Cause, Fix, Pull request, Tests. Never any spend. */
export function whatAndWhy(o: { number: string; summary: string; jira: string; pr: PrFacts; cause?: string; fix?: string; tests?: string[]; files?: string[]; group?: string }): string {
  const cause = o.cause?.trim() || 'The investigation did not record a separate cause; the ticket and the journal describe the failure (see the references above).';
  const fix = o.fix?.trim() || `${o.pr.title}.`;
  const tests = o.tests && o.tests.length ? o.tests.map((t) => `- ${t}`).join('\n') : '- The J.O.B.S pipeline ran validation, tests and checks before the pull request was opened; the pull request shows their results.';
  const files = o.files && o.files.length ? `\n\nFiles changed:\n${o.files.slice(0, 12).map((f) => `- ${f}`).join('\n')}` : '';
  return [
    `# What and why: ${o.number}`,
    '',
    `**For:** the caller and the support team${o.group ? ` (${o.group})` : ''}. **Ticket:** ${o.number}, ${o.summary}.`,
    '',
    '| Reference | Value |',
    '|---|---|',
    `| ITSM ticket | ${o.number} |`,
    `| Jira ticket | ${o.jira} |`,
    `| Pull request | ${o.pr.url ?? `${o.pr.repo}#${o.pr.number}`} |`,
    '',
    '## Cause',
    cause,
    '',
    '## Fix',
    `${fix}${files}`,
    '',
    '## Pull request',
    `${o.pr.title} (${o.pr.repo}#${o.pr.number}), merged.`,
    '',
    '## Tests',
    tests,
  ].join('\n');
}

const issueStatus = (raw: unknown): IssueStatus => {
  const f = ((raw as { fields?: unknown })?.fields ?? {}) as Record<string, unknown>;
  const s = (f.status && typeof f.status === 'object' ? f.status : {}) as Record<string, unknown>;
  const cat = (s.statusCategory && typeof s.statusCategory === 'object' ? (s.statusCategory as Record<string, unknown>).key : undefined) as string | undefined;
  return { name: typeof s.name === 'string' ? s.name : '', ...(typeof cat === 'string' ? { category: cat } : {}) };
};
const issueAssignee = (raw: unknown): string => {
  const f = ((raw as { fields?: unknown })?.fields ?? {}) as Record<string, unknown>;
  const a = (f.assignee && typeof f.assignee === 'object' ? f.assignee : {}) as Record<string, unknown>;
  return typeof a.name === 'string' ? a.name : '';
};
const issueField = (raw: unknown, k: string): string => {
  const f = ((raw as { fields?: unknown })?.fields ?? {}) as Record<string, unknown>;
  return typeof f[k] === 'string' ? (f[k] as string) : '';
};

// ---------------------------------------------------------------------------------------------------------------------- the lifecycle

export class ItsmLifecycle {
  /** The milestones a waiting progress card will write, per ticket. */
  private readonly pendingKinds = new Map<string, Set<Milestone>>();

  constructor(private readonly p: ItsmLifecyclePorts) {}

  private auto(step: LifecycleStepName): boolean {
    return this.p.autonomous?.(step) === true;
  }

  private line(number: string, kind: ItsmChange['kind'], text: string, rec?: ItsmRecord): void {
    this.p.activity({ kind, number, sysId: rec?.sysId ?? '', title: rec?.shortDescription ?? '', text, tone: 'info', at: this.p.now() });
  }

  private target(number: string): ItsmTarget | undefined {
    const rec = this.p.recordOf(number);
    return rec ? { number: rec.number, table: rec.table, sysId: rec.sysId, stateValue: rec.state.value, title: rec.shortDescription } : undefined;
  }

  // ---- M1: after Triage -------------------------------------------------------------------------------------------------

  /**
   * The agent's triage result (its tool `jobs_itsmTriageResult`). Writes nothing to ServiceNow: it is J.O.B.S's own memory, and the row now reads
   * "Needs routing". A ticket that already has its Jira counterpart is past routing.
   */
  recordTriage(number: string, r: Omit<ItsmTriage, 'at' | 'verdict'> & { verdict: string }): { ok: boolean; message: string } {
    const n = number.toUpperCase();
    if (this.p.links.get(n)?.jira) return { ok: false, message: `${n} already has its Jira ticket (${this.p.links.get(n)!.jira}); it is past routing.` };
    if (!['defect', 'reassign', 'answer', 'other'].includes(r.verdict)) return { ok: false, message: 'The verdict must be defect, reassign, answer or other.' };
    const reason = r.reason.trim();
    if (!reason) return { ok: false, message: 'A triage result needs its reason.' };
    // The result is shown to the person and may become ticket text later: the hardline applies from the start.
    try {
      assertNoSpend({ reason, reply: r.reply, notes: r.notes, cause: r.cause });
    } catch (e) {
      return { ok: false, message: msg(e) };
    }
    const triage: ItsmTriage = { verdict: r.verdict as ItsmTriage['verdict'], reason, ...(r.group?.trim() ? { group: r.group.trim() } : {}), ...(r.reply?.trim() ? { reply: r.reply.trim() } : {}), ...(r.notes?.trim() ? { notes: r.notes.trim() } : {}), ...(r.cause?.trim() ? { cause: r.cause.trim() } : {}), at: this.p.now() };
    this.p.links.set(n, { triaged: true, needs: 'routing', triage });
    this.line(n, 'triage', `Triage finished: ${triage.verdict}. Needs routing`, this.p.recordOf(n));
    this.p.changed();
    return { ok: true, message: `${n} now waits for routing (the person picks on the routing card).` };
  }

  /** The routing options of a ticket, ranked from the evidence. */
  routeOptions(number: string): RouteOption[] {
    const n = number.toUpperCase();
    const rec = this.p.recordOf(n);
    const link = this.p.links.get(n);
    const group = rec?.group?.name;
    const mapped = group ? this.mappedProject(group) : undefined;
    return rankRoutes({ className: rec?.className ?? '', ...(group ? { group } : {}), ...(mapped ? { mappedProject: mapped } : {}), hasRepro: looksLikeRepro(this.p.detailText(n)), ...(link?.triage ? { triage: link.triage } : {}) });
  }

  /** The routing card, while the ticket waits for routing (undefined otherwise). */
  routingCard(number: string): FocusDecision | undefined {
    const n = number.toUpperCase();
    if (this.p.links.get(n)?.needs !== 'routing') return undefined;
    return routingDecision(n, this.routeOptions(n), { answered: !!this.p.links.get(n)?.answered });
  }

  private mappedProject(group: string): string | undefined {
    const m = this.p.mapping();
    const key = Object.keys(m).find((g) => g.toLowerCase() === group.toLowerCase());
    return key && m[key]?.project ? m[key]!.project : undefined;
  }

  /** A routing button: opens that route's consent card (asks once for a project when the group is unmapped). Writes nothing. */
  async route(number: string, id: RouteId): Promise<{ ok: boolean; message?: string }> {
    const n = number.toUpperCase();
    const t = this.target(n);
    const snow = this.p.snow();
    if (!t) return { ok: false, message: `${n} is not in the list the poll read; refresh and try again.` };
    if (id === 'other') {
      // Free text into the ITSM chat: it writes nothing to a ticket system, so the card is only the text box. The routing card stays.
      await this.p.actions.propose({
        kind: 'route-other',
        target: t,
        title: `Tell the ITSM chat what to do with ${n}.`,
        text: '',
        textLabel: 'Your instruction',
        confirmLabel: 'Send to the ITSM chat',
        label: 'Needs routing',
        rank: 1,
        foot: 'The text goes to the chat "ITSM - ' + n + '". Nothing is written to ServiceNow or Jira.',
        run: async ({ text }) => {
          if (!text.trim()) return { ok: false, message: 'Write what you want first.' };
          const out = await this.other(n, text);
          return out.ok ? { ok: true, message: 'Sent to the ITSM chat.' } : { ok: false, message: out.message ?? 'The chat could not be reached.' };
        },
      });
      this.p.changed();
      return { ok: true };
    }
    if (!snow) return { ok: false, message: 'ServiceNow is not connected (sign in first).' };
    const link = this.p.links.get(n);
    if (id === 'defect') return this.openDefect(n, t);
    if (id === 'reassign') {
      const suggested = link?.triage?.group;
      const names = [...new Set([...(suggested ? [suggested] : []), ...this.p.groups()])].filter((g) => g.toLowerCase() !== (this.p.recordOf(n)?.group?.name ?? '').toLowerCase());
      if (names.length === 0) return { ok: false, message: 'There is no other group to offer: name one in the ITSM chat.' };
      const { outcome } = await this.p.actions.propose(
        {
          kind: 'route-reassign',
          target: t,
          title: `Reassign ${n} to another group? You are unassigned afterwards.`,
          text: '',
          textLabel: 'A work note for the new group (optional)',
          choices: names.map((g) => ({ value: g, label: g })),
          choiceVerb: 'Reassign to',
          label: 'Needs routing',
          rank: 1,
          run: ({ text, choice }) => this.reassign(n, t, choice ?? '', text),
        },
        this.auto('reassign'),
      );
      this.p.changed();
      return outcome && !outcome.ok ? { ok: false, message: outcome.message } : { ok: true };
    }
    // answer: two steps. Click 1 posts the reply to the caller; click 2 resolves with notes of their own.
    if (link?.answered) return this.openResolve(n, t);
    const { outcome } = await this.p.actions.propose(
      {
        kind: 'route-answer',
        target: t,
        title: `Answer ${n}? The caller gets this reply as a comment. The ticket stays open; resolving it is the next step.`,
        text: link?.triage?.reply ?? '',
        textLabel: 'The reply to the caller',
        confirmLabel: 'Post the answer',
        label: 'Needs routing',
        rank: 1,
        foot: 'Step 1 of 2: only the comment is written (checked afterwards). The resolution is a separate card with its own text.',
        run: ({ text }) => this.answer(n, t, text),
      },
      false, // the reply is the person's call, whatever the autonomy setting
    );
    this.p.changed();
    return outcome && !outcome.ok ? { ok: false, message: outcome.message } : { ok: true };
  }

  /** Step 2 of Answer, then resolve: the resolution card, with a text of its own (the triage's notes draft, else empty) and the instance's codes. */
  private async openResolve(n: string, t: ItsmTarget): Promise<{ ok: boolean; message?: string }> {
    const snow = this.p.snow();
    if (!snow) return { ok: false, message: 'ServiceNow is not connected (sign in first).' };
    let codes: SnowChoice[] = [];
    try {
      codes = await snow.choices(t.table, 'close_code');
    } catch {
      codes = [];
    }
    const { outcome } = await this.p.actions.propose(
      {
        kind: 'route-resolve',
        target: t,
        title: `Resolve ${n}? Pick the resolution code. The notes below are recorded on the ticket.`,
        text: this.p.links.get(n)?.triage?.notes ?? '',
        textLabel: 'The resolution notes',
        choices: codes.length ? codes : [DEFAULT_CODE],
        choiceVerb: 'Resolve:',
        label: 'Needs routing',
        rank: 1,
        foot: 'Step 2 of 2: the reply was already posted. This writes the resolution notes and the code (checked afterwards). Cancel leaves the ticket open.',
        run: ({ text, choice }) => this.resolveStep(n, t, choice ?? DEFAULT_CODE.value, text),
      },
      false, // resolving is never autonomous
    );
    this.p.changed();
    return outcome && !outcome.ok ? { ok: false, message: outcome.message } : { ok: true };
  }

  private async openDefect(n: string, t: ItsmTarget): Promise<{ ok: boolean; message?: string }> {
    const snow = this.p.snow();
    const jira = this.p.jira();
    if (!snow) return { ok: false, message: 'ServiceNow is not connected (sign in first).' };
    if (!jira || !jira.baseUrl()) return { ok: false, message: 'Jira is not set up, so a defect ticket cannot be made.' };
    const existing = this.p.links.get(n)?.jira;
    const rec = this.p.recordOf(n);
    let project = '';
    if (!existing) {
      const group = rec?.group?.name ?? '';
      project = (group ? this.mappedProject(group) : undefined) ?? '';
      if (!project) {
        // Asked once; the answer is saved as a mapping (group > Jira project), so the next defect of the group does not ask.
        const asked = (await this.p.askProject(group || 'this ticket'))?.trim().toUpperCase();
        if (!asked) return { ok: false, message: 'No Jira project was chosen, so no ticket was made.' };
        if (!/^[A-Z][A-Z0-9]{1,9}$/.test(asked)) return { ok: false, message: `'${asked}' is not a Jira project key like ABC.` };
        project = asked;
        if (group) await this.p.saveMapping(group, project);
        this.p.trace(`[jobs-itsm] ${n}: the Jira project ${project} was saved for the group "${group}"`);
      }
    }
    let ctx: ItsmContext;
    try {
      ctx = await gatherContext(snow, { number: n, table: t.table, sysId: t.sysId }, this.p.now());
    } catch (e) {
      return { ok: false, message: `The ticket could not be read for the Jira description: ${msg(e)}` };
    }
    const summary = `[${n}] ${ctx.shortDescription}`.slice(0, 250);
    const description = defectDescription(ctx, this.p.links.get(n)?.triage);
    const q = existing
      ? `Finish the defect for ${n}? ${existing} already exists; it is moved to In Progress, assigned to you, and ${n} gets a work note naming it.`
      : `Create a Jira ticket in ${project} for ${n}? It is moved to In Progress, assigned to you, and ${n} gets a work note naming its key.`;
    const { outcome } = await this.p.actions.propose(
      {
        kind: 'route-defect',
        target: t,
        title: q,
        text: description,
        textLabel: `The Jira description (the summary is "${summary}")`,
        confirmLabel: existing ? `Finish ${existing}` : `Create in ${project}`,
        label: 'Needs routing',
        rank: 1,
        foot: 'Both tickets name each other. Nothing is written until you press the button; each write is checked afterwards.',
        run: ({ text }) => this.createDefect(n, t, { project, summary, description: text }),
      },
      this.auto('defect'),
    );
    this.p.changed();
    return outcome && !outcome.ok ? { ok: false, message: outcome.message } : { ok: true };
  }

  // ---- M2: the defect -----------------------------------------------------------------------------------------------------

  /**
   * Creates the Jira ticket and carries the rest out, each write verified. The link is written as soon as the ticket exists, so a failure further
   * on is resumed (not duplicated) by the next press: `done` says which parts are finished.
   */
  async createDefect(n: string, t: ItsmTarget, d: { project: string; summary: string; description: string }): Promise<ItsmOutcome> {
    const jira = this.p.jira();
    const life = this.p.jiraLife();
    const snow = this.p.snow();
    if (!jira || !life) return { ok: false, message: 'Jira is not connected, so nothing was written.' };
    if (!snow) return { ok: false, message: 'ServiceNow is not connected, so nothing was written.' };
    assertNoSpend({ 'Jira summary': d.summary, 'Jira description': d.description });
    const runId = this.p.runId();
    let key = this.p.links.get(n)?.jira;
    if (!key) {
      try {
        const made = await createIssue({ jira, acceptance: new AcceptanceFieldResolver(jira, () => undefined) }, { projectKey: d.project, summary: d.summary, description: d.description, issueType: this.p.defectIssueType?.()?.trim() || 'Bug' }, runId);
        key = made.key;
      } catch (e) {
        return { ok: false, message: `Jira would not create the ticket in ${d.project}: ${msg(e)}. Nothing was linked.` };
      }
      // Verified: read back, it must exist, carry the summary and name the ITSM number.
      try {
        const back = await jira.issue(key, ['summary', 'description']);
        const desc = issueField(back, 'description');
        if (issueField(back, 'summary') !== d.summary || !desc.includes(n)) throw new Error('the ticket read back does not carry the summary and the ITSM number');
      } catch (e) {
        // It exists: link it anyway (a duplicate on retry is worse), and say the check failed.
        this.p.links.set(n, { jira: key, made: true });
        return { ok: false, message: `${key} was created, but reading it back failed (${msg(e)}). It is linked to ${n}; press the button again to finish the rest.` };
      }
      this.p.links.set(n, { jira: key, made: true });
      this.line(n, 'jira', `Jira ticket ${key} created in ${d.project} for ${n}`, this.p.recordOf(n));
    }
    // In Progress: the existing lifecycle (the instance's own transitions), verified by reading the status.
    const moved: StepOutcome = await life.moveTo(key, 'start', runId);
    if (moved.status === 'unknown' || moved.status === 'error') return { ok: false, message: `${key} exists and is linked, but it could not be moved to In Progress: ${moved.message}. Press the button again to finish.` };
    try {
      const st = issueStatus(await jira.issue(key, ['status']));
      if (statusLevel(st) < 1) throw new Error(`Jira still says ${st.name || 'not started'}`);
    } catch (e) {
      return { ok: false, message: `${key} is linked, but the move to In Progress was not confirmed: ${msg(e)}. Press the button again to finish.` };
    }
    // Assigned to me, verified.
    try {
      const login = (await jira.myself()).name;
      if (issueAssignee(await jira.issue(key, ['assignee'])).toLowerCase() !== login.toLowerCase()) {
        await jiraWrites(jira).assign(key, login, { runId });
        const after = issueAssignee(await jira.issue(key, ['assignee']));
        if (after.toLowerCase() !== login.toLowerCase()) throw new Error(`Jira shows ${after || 'nobody'} as the assignee`);
      }
    } catch (e) {
      return { ok: false, message: `${key} is linked and In Progress, but assigning it to you was not confirmed: ${msg(e)}. Press the button again to finish.` };
    }
    // The ITSM side names the Jira key (verified by the client: sys_mod_count and the marker).
    const link = this.p.links.get(n);
    if (!link?.posted?.includes('named')) {
      const url = jira.baseUrl() ? `${jira.baseUrl(key).replace(/\/$/, '')}/browse/${key}` : key;
      const note = `Defect: the Jira ticket ${key} was created for this ticket (${url}). It is In Progress and assigned to the handler.`;
      try {
        await snow.workNote(t.table, t.sysId, note, { runId });
      } catch (e) {
        return { ok: false, message: `${key} is ready in Jira, but the work note on ${n} naming it was not written: ${msg(e)}. Press the button again to finish.` };
      }
      this.p.links.set(n, { posted: [...(link?.posted ?? []), 'named'] });
    }
    this.p.links.set(n, { needs: undefined });
    this.line(n, 'jira', `${key} is In Progress and assigned to you; ${n} names it. Needs start`, this.p.recordOf(n));
    this.p.trace(`[jobs-itsm] ${n}: defect ${key} created, In Progress, assigned, linked both ways`);
    return { ok: true, message: `${key} created for ${n}: In Progress, assigned to you, both tickets name each other. Start runs the pipeline.` };
  }

  private async reassign(n: string, t: ItsmTarget, group: string, note: string): Promise<ItsmOutcome> {
    const snow = this.p.snow();
    if (!snow) return { ok: false, message: 'ServiceNow is not connected, so nothing was written.' };
    if (!group.trim()) return { ok: false, message: 'Pick the group.' };
    const w = { runId: this.p.runId() };
    try {
      await snow.assign(t.table, t.sysId, { group }, w);
      await snow.unassign(t.table, t.sysId, w);
      if (note.trim()) await snow.workNote(t.table, t.sysId, note.trim(), w);
    } catch (e) {
      return { ok: false, message: `Not reassigned: ${msg(e)}` };
    }
    this.p.links.set(n, { needs: undefined, triage: undefined, answered: undefined });
    this.line(n, 'assigned', `You reassigned ${n} to ${group}`, this.p.recordOf(n));
    return { ok: true, message: `${n} is reassigned to ${group} and unassigned from you (checked).` };
  }

  /** Click 1: the reply to the caller, a verified comment. Remembered, so a retry never posts it twice. Then the Resolve card is offered (a card, not a write). */
  private async answer(n: string, t: ItsmTarget, text: string): Promise<ItsmOutcome> {
    const snow = this.p.snow();
    if (!snow) return { ok: false, message: 'ServiceNow is not connected, so nothing was written.' };
    if (!text.trim()) return { ok: false, message: 'Answering needs the reply text.' };
    if (this.p.links.get(n)?.answered) return { ok: false, message: `${n} was already answered; resolve it with the Resolve card.` };
    try {
      await snow.comment(t.table, t.sysId, text, { runId: this.p.runId() });
    } catch (e) {
      return { ok: false, message: `The reply was not posted: ${msg(e)}` };
    }
    this.p.links.set(n, { answered: { at: this.p.now(), text } });
    this.line(n, 'comment', `You answered ${n} (reply posted); it is still open`, this.p.recordOf(n));
    await this.openResolve(n, t);
    return { ok: true, message: `${n} answered (checked). Resolve it now, or leave it open.` };
  }

  /** Click 2: the resolution, a verified resolve with its own notes and the instance's code. */
  private async resolveStep(n: string, t: ItsmTarget, code: string, text: string): Promise<ItsmOutcome> {
    const snow = this.p.snow();
    if (!snow) return { ok: false, message: 'ServiceNow is not connected, so nothing was written.' };
    if (!text.trim()) return { ok: false, message: 'Resolving needs resolution notes.' };
    try {
      await snow.resolve(t.table, t.sysId, { code, notes: text }, { runId: this.p.runId() });
    } catch (e) {
      return { ok: false, message: `Resolving ${n} failed: ${msg(e)}` };
    }
    this.p.links.set(n, { needs: undefined, triage: undefined, answered: undefined });
    this.line(n, 'state', `You resolved ${n} (${code})`, this.p.recordOf(n));
    this.p.actions.delivered(n);
    return { ok: true, message: `${n} resolved (checked).` };
  }

  /** The routing card's "Other": the person's free text goes into the ITSM chat. */
  async other(number: string, text: string): Promise<{ ok: boolean; message?: string }> {
    return this.p.sendToChat(number.toUpperCase(), text);
  }

  // ---- M3: progress posts -------------------------------------------------------------------------------------------------

  /** A pipeline milestone of a Jira ticket that belongs to an ITSM ticket: a short work note, consented unless autonomous. */
  async milestone(jiraKey: string, kind: Milestone, pr?: Partial<Pick<PrFacts, 'url' | 'title' | 'branch'>>): Promise<{ status: 'not-itsm' | 'already' | 'dismissed' | 'offered' | 'posted' | 'failed'; message?: string }> {
    const n = this.p.links.itsmOf(jiraKey);
    if (!n) return { status: 'not-itsm' };
    const link = this.p.links.get(n);
    if (link?.posted?.includes(kind)) return { status: 'already' };
    if (link?.dismissed?.includes(kind)) return { status: 'dismissed' }; // "Don't post": never offered again
    const t = this.target(n);
    if (!t) return { status: 'failed', message: `${n} is not in the list the poll read.` };
    const text = progressText(kind, jiraKey.toUpperCase(), pr);
    const kinds = this.pendingKinds.get(n) ?? new Set<Milestone>();
    kinds.add(kind);
    this.pendingKinds.set(n, kinds);
    const { card, outcome } = await this.p.actions.propose(
      {
        kind: 'progress',
        target: t,
        title: `Post a progress note on ${n}? Only fulfillers see it.`,
        text,
        textLabel: 'The work note',
        confirmLabel: 'Add work note',
        label: 'Progress',
        rank: 3,
        foot: 'A short progress update from the pipeline. Never any spend. Checked after it is written.',
        run: ({ text: final }) => this.postProgress(n, t, final),
      },
      this.auto('progress'),
    );
    // A card waiting for the person is kept in the link store (the draft, not a write), so a reload can offer it again.
    if (card && !outcome && card.text !== undefined) this.p.links.set(n, { pendingProgress: { kinds: [...kinds], text: card.text } });
    this.p.changed();
    if (outcome) return outcome.ok ? { status: 'posted', message: outcome.message } : { status: 'failed', message: outcome.message };
    return card ? { status: 'offered' } : { status: 'failed' };
  }

  /**
   * The progress card of a note that was waiting when the window reloaded, rebuilt from the stored draft. It is only ever a card (the person's
   * click is the consent, whatever the autonomy setting), and a milestone already posted is dropped from it, so nothing is written twice.
   */
  async ensureProgressCard(number: string): Promise<void> {
    const n = number.toUpperCase();
    const link = this.p.links.get(n);
    const pending = link?.pendingProgress;
    if (!pending) return;
    if (this.p.actions.cardsOf(n).some((c) => c.kind === 'progress')) return;
    const posted = new Set(link?.posted ?? []);
    const gone = new Set(link?.dismissed ?? []);
    const kinds = pending.kinds.filter((k) => !posted.has(k) && !gone.has(k)) as Milestone[];
    const t = this.target(n);
    if (kinds.length === 0) {
      this.p.links.set(n, { pendingProgress: undefined });
      return;
    }
    if (!t) return;
    this.pendingKinds.set(n, new Set([...(this.pendingKinds.get(n) ?? []), ...kinds]));
    await this.p.actions.propose({
      kind: 'progress',
      target: t,
      title: `Post a progress note on ${n}? Only fulfillers see it.`,
      text: pending.text,
      textLabel: 'The work note',
      confirmLabel: 'Add work note',
      label: 'Progress',
      rank: 3,
      foot: 'A short progress update from the pipeline. Never any spend. Checked after it is written.',
      run: ({ text: final }) => this.postProgress(n, t, final),
    });
    this.p.changed();
  }

  /**
   * "Don't post": the person will never post the waiting progress note(s). Each pending milestone is recorded as dismissed (so none is offered
   * again, after a reload either), the card goes, and one Activity line says so per milestone. Writes nothing to ServiceNow.
   */
  dismissProgress(number: string): { ok: boolean; dismissed: Milestone[] } {
    const n = number.toUpperCase();
    const link = this.p.links.get(n);
    const posted = new Set(link?.posted ?? []);
    const already = new Set(link?.dismissed ?? []);
    const pending = new Set<string>([...(this.pendingKinds.get(n) ?? []), ...(link?.pendingProgress?.kinds ?? [])]);
    const fresh = [...pending].filter((k) => !posted.has(k) && !already.has(k)) as Milestone[];
    for (const c of this.p.actions.cardsOf(n)) if (c.kind === 'progress') this.p.actions.cancel(c.id);
    this.pendingKinds.delete(n);
    if (link || fresh.length) this.p.links.set(n, { dismissed: [...new Set([...already, ...fresh])], pendingProgress: undefined });
    for (const k of fresh) this.line(n, 'progress', `Progress note not posted (${MILESTONE_WORD[k] ?? k})`, this.p.recordOf(n));
    this.p.changed();
    return { ok: true, dismissed: fresh };
  }

  private async postProgress(n: string, t: ItsmTarget, text: string): Promise<ItsmOutcome> {
    const snow = this.p.snow();
    if (!snow) return { ok: false, message: 'ServiceNow is not connected, so nothing was written.' };
    if (!text.trim()) return { ok: false, message: 'A work note needs text.' };
    try {
      await snow.workNote(t.table, t.sysId, text, { runId: this.p.runId() });
    } catch (e) {
      return { ok: false, message: `Not written: ${msg(e)}` };
    }
    const kinds = [...(this.pendingKinds.get(n) ?? [])];
    this.pendingKinds.delete(n);
    this.p.links.set(n, { posted: [...new Set([...(this.p.links.get(n)?.posted ?? []), ...kinds])], pendingProgress: undefined });
    this.line(n, 'progress', `Progress posted on ${n}: ${snippet(text)}`, this.p.recordOf(n));
    return { ok: true, message: `Progress note on ${n} written and verified.` };
  }

  // ---- M4: what and why -------------------------------------------------------------------------------------------------

  /**
   * The Jira ticket's pull request merged. When the ticket belongs to an ITSM ticket this is the ITSM lifecycle's, not the Jira "Move to Done"
   * question's: the merged progress note is offered, the report is drafted and the row reads "Needs approval". Returns false for any other ticket.
   */
  async onMerged(jiraKey: string, pr: PrFacts): Promise<boolean> {
    const n = this.p.links.itsmOf(jiraKey);
    if (!n) return false;
    const link = this.p.links.get(n);
    if (link?.report && link.report.pr.repo === pr.repo && link.report.pr.number === pr.number) return true; // this merge is already drafted
    const rec = this.p.recordOf(n);
    let facts: ReportFacts = {};
    try {
      facts = (await this.p.facts?.(jiraKey, pr)) ?? {};
    } catch (e) {
      this.p.trace(`[jobs-itsm] the report facts of ${jiraKey} could not be read: ${msg(e)}`);
    }
    const text = whatAndWhy({ number: n, summary: rec?.shortDescription ?? n, jira: jiraKey.toUpperCase(), pr, ...(link?.triage?.cause ? { cause: link.triage.cause } : {}), ...facts, ...(rec?.group?.name ? { group: rec.group.name } : {}) });
    const report: ItsmReport = { text, pr: { repo: pr.repo, number: pr.number, ...(pr.url ? { url: pr.url } : {}), title: pr.title, ...(pr.sha ? { sha: pr.sha } : {}) } };
    this.p.links.set(n, { needs: 'approval', report });
    this.line(n, 'report', `Merged: the What-and-Why report for ${n} is drafted. Needs approval`, rec);
    await this.milestone(jiraKey, 'merged', pr);
    await this.ensureApprovalCard(n);
    this.p.changed();
    return true;
  }

  /** The approval card of a drafted report (also rebuilt after a reload from the stored draft). The resolution codes are the instance's. */
  async ensureApprovalCard(number: string): Promise<ItsmOutcome | undefined> {
    const n = number.toUpperCase();
    const link = this.p.links.get(n);
    const t = this.target(n);
    if (!link?.report || link.needs !== 'approval' || !t) return undefined;
    if (this.p.actions.cardsOf(n).some((c) => c.kind === 'publish')) return undefined;
    let codes: SnowChoice[] = [];
    try {
      codes = (await this.p.snow()?.choices(t.table, 'close_code')) ?? [];
    } catch {
      codes = [];
    }
    const key = link.jira ?? 'the Jira ticket';
    const { card } = await this.p.actions.propose({
      kind: 'publish',
      target: t,
      title: `Approve the What-and-Why report for ${n}? It resolves ${n} and closes ${key}.`,
      text: link.report.text,
      textLabel: 'The What-and-Why report',
      choices: codes.length ? codes : [DEFAULT_CODE],
      choiceVerb: 'Approve and resolve:',
      label: 'Needs approval',
      rank: 0,
      foot: `Approving writes this report as the resolution notes of ${n} and as a comment on ${key}, which closes it. Both writes are checked. There is no spend in it.`,
      run: ({ text, choice }) => this.publish(n, t, choice ?? DEFAULT_CODE.value, text),
    });
    void card;
    return undefined;
  }

  /** The approved report: resolution notes on ServiceNow (the instance's resolution code), then a Jira comment that closes the ticket through the existing lifecycle. */
  async publish(n: string, t: ItsmTarget, code: string, text: string): Promise<ItsmOutcome> {
    const link = this.p.links.get(n);
    const rep = link?.report;
    if (!rep || !link?.jira) return { ok: false, message: 'There is no report waiting for this ticket.' };
    if (!text.trim()) return { ok: false, message: 'The report is empty, so nothing was published.' };
    const snow = this.p.snow();
    const jira = this.p.jira();
    const life = this.p.jiraLife();
    if (!snow || !jira || !life) return { ok: false, message: 'ServiceNow and Jira both have to be connected to publish, so nothing was written.' };
    const key = link.jira;
    const runId = this.p.runId();
    let report: ItsmReport = { ...rep, text };
    if (!report.snow) {
      try {
        await snow.resolve(t.table, t.sysId, { code, notes: text }, { runId });
      } catch (e) {
        return { ok: false, message: `Not published: resolving ${n} failed (${msg(e)}). Nothing was changed in Jira.` };
      }
      report = { ...report, snow: true };
      this.p.links.set(n, { report });
      this.line(n, 'state', `${n} resolved with the approved report (${code})`, this.p.recordOf(n));
    }
    if (!report.jira) {
      const out = await life.publishDone(key, { repo: rep.pr.repo, number: rep.pr.number, ...(rep.pr.url ? { url: rep.pr.url } : {}), title: rep.pr.title }, rep.pr.sha, text, runId, 'model');
      if (out.status !== 'done' && out.status !== 'already') return { ok: false, message: `${n} is resolved, but ${key} was not closed: ${out.status === 'error' ? out.message : 'the comment was not posted'}. Press the button again to retry the Jira part.` };
      try {
        const st = issueStatus(await jira.issue(key, ['status']));
        if (statusLevel(st) < 3) throw new Error(`Jira says ${st.name || 'not done'}`);
      } catch (e) {
        return { ok: false, message: `${n} is resolved and ${key} was commented, but Jira did not confirm it is closed: ${msg(e)}. Press the button again to retry.` };
      }
      report = { ...report, jira: true };
      this.line(n, 'jira', `${key} commented and closed with the approved report`, this.p.recordOf(n));
    }
    this.p.links.set(n, { needs: undefined, report });
    this.p.trace(`[jobs-itsm] ${n}: report published; ${n} resolved, ${key} closed`);
    return { ok: true, message: `${n} is resolved and ${key} is closed with the approved report (both checked).` };
  }
}
