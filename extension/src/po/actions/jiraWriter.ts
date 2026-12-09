// / S2: the PO actions' writer, over the same Jira client every other J.O.B.S write uses (so the provenance marker, the run id check
// and the write-only-through-this-client rule hold). It performs a `PoWriteOp` ONLY with a consent whose text is not empty, and never writes
// the ticket's intent: there is no op for it, and the only description it writes is the earlier text the Jira changelog gave back, or the text of a
// ticket the person created from their own draft (`createTicket`).
//
// S2 made this the ONE writer that creates tickets (the pre-2.3 `createEngine` + `storyWriter` are gone) and kept their stronger guarantees:
//   - a LOGGED approval: every write is recorded before it is sent (who said yes, how, a hash of the text shown) and after (what happened);
//   - re-checked at write time: PO mode and the kill switch, again, the instant before the request goes (the registry checked earlier);
//   - the provenance marker, through the Jira client; Dev mode refuses (the same re-check);
//   - the creation itself is `jira/createIssue.ts`, the one module that calls `JiraPort.create`.
// `vscode`-free.

import { setFlag } from '../../jira/flag.js';
import { JiraApiError, JiraForbiddenError } from '../../jira/errors.js';
import { RateLimitError } from '../../inbox/feedTypes.js';
import { acceptanceTargets, checklistItems, createIssue, withCriteriaSection } from '../../jira/createIssue.js';
import { teamField } from '../../jira/team.js';
import { stripProvenanceMarker } from '../../provenance/marker.js';
import { withResearchSection } from '../../research/po/researchSection.js';
import type { JiraPort } from '../../jira/types.js';
import { AcceptanceFieldResolver, isChecklistObject } from '../../live/acceptanceField.js';
import type { ExecMode } from '../../wizard/types.js';
import { batchLabelOf } from '../tracker/creations.js';
import { textHash, type WriteLog } from './approvalLog.js';
import { AUTONOMY_OPS, type PoAllowance, type PoConsent, type PoReactionPort, type PoWriter, type PoWriteOp, type PoWriteOutcome } from './types.js';
import { jiraWrites } from '../../jira/writeFunnel.js';
import { forTicket } from '../../projects/projects.js';
import { hardlines } from '../../hardlines/index.js';

export interface JiraPoWriterDeps {
  jira: JiraPort;
  /** The native reaction (thumbs); without it a `reaction` op is refused. */
  reactions?: PoReactionPort;
  /** A fresh run id per write: the provenance marker names it. */
  runId?: () => string;
  trace?: (line: string) => void;
  /** Re-checked the instant before every write: PO mode on, kill switch off. Absent: only the registry's earlier check applies. */
  gate?: { mode(): Promise<ExecMode>; stopped(): Promise<boolean> };
  /** The logged approval (before) and outcome (after) of every write. */
  log?: WriteLog;
  /** `jobs.jira.acceptanceCriteriaField`. */
  acceptanceField?: () => string | undefined;
  /** A ticket was moved to review (a PR) or closed through J.O.B.S: its spend is summed into the local record. Never written to Jira. */
  delivered?: (key: string, step: 'pr' | 'closed') => void;
}

/**
 * The allowance `dispute-story-in-dev` (hardlines/registry.ts ALLOWANCE_HARDLINES), Opus ruling B6 #1. In Dev mode the writer refuses every PO write
 * (rule `po-write-needs-po-mode`) EXCEPT one `createTicket` that comes from the dispute settle path (devagent/pipeline/disputeStory.ts passes this token) with the
 * person's own click on the dispute card as its consent. The token is not enough alone: the op must be a createTicket and the consent a `panel-click`. The kill
 * switch and an unconfirmed mode still refuse. Enforce (the default) means the exception is ON; Warn is not meaningful for an allowance, so it has no setting.
 */
export const DISPUTE_STORY_ALLOWANCE: PoAllowance = Object.freeze({ allowance: 'dispute-story-in-dev' as const });
/** The allowance `dev-action-jira-write` (hardlines/registry.ts): Dev mode may write ONE Jira comment or link for a Developer action, after the person's panel click. Nothing else. */
export const DEV_ACTION_JIRA_ALLOWANCE: PoAllowance = Object.freeze({ allowance: 'dev-action-jira-write' as const });

let seq = 0;
const defaultRunId = (): string => `po-act-${Date.now().toString(36)}-${(seq += 1)}`;

export class JiraPoWriter implements PoWriter {
  private readonly acceptance: AcceptanceFieldResolver;

  constructor(private readonly d: JiraPoWriterDeps) {
    this.acceptance = new AcceptanceFieldResolver(d.jira, d.acceptanceField ?? (() => undefined));
  }

  async apply(op: PoWriteOp, consent: PoConsent, exception?: PoAllowance): Promise<PoWriteOutcome> {
    // Each refusal below is a hardline RULE (hardlines/registry.ts): Enforce by default (the refusal, word for word); Warn (jobs.rules.warn) lets the write go ahead and says so.
    if (!consent?.text?.trim() && (!consent || hardlines.check('consent-before-jira-write', `${op.kind} ${op.key ?? ''}: no consent text came with the write`) === 'refuse')) return { kind: 'refused', reason: 'No consent text came with the write, so nothing was written.' };
    // A switch's standing consent covers its own act and nothing else: the intent, an answer, an epic or a label, a close, another person's text are never done on their own.
    if (consent.via === 'autonomy' && !AUTONOMY_OPS.has(op.kind) && hardlines.check('autonomy-never-automated', `${op.kind} ${op.key ?? ''}: not an autonomy switch's own act`) === 'refuse') return await this.finish(op, consent, { kind: 'refused', reason: `A ${op.kind} is never done by an autonomy switch: it is always the person's, so nothing was written.` });
    // Re-checked NOW, at write time: the registry looked earlier, and things change (the person switched mode, pressed stop).
    if (this.d.gate) {
      try {
        if (await this.d.gate.stopped()) return await this.finish(op, consent, { kind: 'refused', reason: 'J.O.B.S is stopped (kill switch), so nothing was written.' });
        const disputeStory = (exception === DISPUTE_STORY_ALLOWANCE && op.kind === 'createTicket' && consent.via === 'panel-click') ||
          // The allowance `dev-action-jira-write`: a Developer action's Jira comment or link, after the person's click (lmtools/devActionPorts.ts passes the token)
          (exception === DEV_ACTION_JIRA_ALLOWANCE && (op.kind === 'comment' || op.kind === 'link') && consent.via === 'panel-click');
        if ((await this.d.gate.mode()) !== 'po' && !disputeStory && hardlines.check('po-write-needs-po-mode', `${op.kind} ${op.key ?? ''}: J.O.B.S is in Dev mode`) === 'refuse') return await this.finish(op, consent, { kind: 'refused', reason: 'J.O.B.S is in Dev mode, so a PO write was refused and nothing was written.' });
      } catch {
        if (hardlines.check('po-write-needs-po-mode', `${op.kind} ${op.key ?? ''}: the mode could not be confirmed`) === 'refuse') return await this.finish(op, consent, { kind: 'refused', reason: 'J.O.B.S could not confirm its mode, so nothing was written.' });
      }
    }
    await this.log({ at: Date.now(), op: op.kind, key: op.key, event: 'approved', via: consent.via, textHash: textHash(consent.text) });
    // On the instance of the ticket (or the project of a new one) the write is about.
    const outcome = await forTicket(op.key && /-\d+$/.test(op.key) ? op.key : 'project' in op && typeof op.project === 'string' ? op.project : op.key, () => this.perform(op, consent));
    return this.finish(op, consent, outcome);
  }

  private async finish(op: PoWriteOp, consent: PoConsent, outcome: PoWriteOutcome): Promise<PoWriteOutcome> {
    await this.log({
      at: Date.now(),
      op: op.kind,
      key: op.key,
      event: outcome.kind === 'written' ? (outcome.adopted ? 'adopted' : 'written') : outcome.kind,
      via: consent.via,
      ...(outcome.kind === 'written' ? (outcome.createdKey ? { detail: outcome.createdKey } : {}) : { detail: outcome.kind === 'refused' ? outcome.reason : outcome.message }),
    });
    return outcome;
  }

  private async log(entry: Parameters<WriteLog['record']>[0]): Promise<void> {
    try {
      await this.d.log?.record(entry);
    } catch (err) {
      this.d.trace?.(`[jobs-po] the write log could not be written: ${err instanceof Error ? err.message : String(err)}`); // never stops the write the person agreed to
    }
  }

  private async perform(op: PoWriteOp, _consent: PoConsent): Promise<PoWriteOutcome> {
    const write = { runId: (this.d.runId ?? defaultRunId)() };
    const { jira } = this.d;
    try {
      switch (op.kind) {
        case 'comment':
          await jiraWrites(jira).comment(op.key, op.text, write);
          return done(this.d, op, `commented on ${op.key}`);
        case 'link':
          await jiraWrites(jira).linkIssues(op.key, op.to, write);
          return done(this.d, op, `linked ${op.key} to ${op.to} as relates to`);
        case 'researchSection': {
          if (!op.section.trim().startsWith('## PO Research')) return { kind: 'refused', reason: 'That is not a PO Research section, so nothing was written.' };
          // A FRESH read the instant before the write: what someone typed a minute ago is not overwritten.
          const raw = await jira.issue(op.key, ['description']);
          const fields = (raw as { fields?: { description?: unknown } }).fields;
          const current = typeof fields?.description === 'string' ? stripProvenanceMarker(fields.description) : '';
          await jiraWrites(jira).editIssue(op.key, { description: withResearchSection(current, op.section) }, write);
          return done(this.d, op, `put the PO Research section in the description of ${op.key}`);
        }
        case 'restore':
          await jiraWrites(jira).editIssue(op.key, { description: op.text }, write);
          return done(this.d, op, `restored the ${op.field} of ${op.key}`);
        case 'reaction':
          if (!this.d.reactions) return { kind: 'refused', reason: 'This Jira connection has no comment reactions, so nothing was sent.' };
          await this.d.reactions.add(op.commentId, op.reaction, write);
          return done(this.d, op, `added a thumbs ${op.reaction} reaction on a comment of ${op.key}`);
        case 'labels':
          return await this.update(op, write, { labels: verbs(op.add, op.remove, (x) => x) });
        case 'components':
          return await this.update(op, write, { components: verbs(op.add, op.remove, (x) => ({ name: x })) });
        case 'flag': {
          const r = await setFlag(jira, op.key, op.on, write);
          return r.ok ? done(this.d, op, `${op.on ? 'flagged' : 'took the flag off'} ${op.key}`) : { kind: 'refused', reason: r.message };
        }
        case 'priority':
          if (!jira.updateFields) return noFields();
          await jiraWrites(jira).updateFields!(op.key, { set: { priority: { name: op.priority } } }, write);
          return done(this.d, op, `set the priority of ${op.key} to ${op.priority}`);
        case 'epic': {
          const field = (await jira.fields()).find((f) => f.name === 'Epic Link');
          if (!field) return { kind: 'refused', reason: 'This Jira has no "Epic Link" field J.O.B.S can set, so the epic was not changed.' };
          if (!jira.updateFields) return noFields();
          await jiraWrites(jira).updateFields!(op.key, { set: { [field.id]: op.epic } }, write);
          return done(this.d, op, `set the epic of ${op.key}`);
        }
        case 'team': {
          // The Plans team (Advanced Roadmaps): its id as a string on Data Center; null takes the team off
          const field = teamField(await jira.fields());
          if (!field) return { kind: 'refused', reason: 'This Jira has no Team field (Advanced Roadmaps) J.O.B.S can set, so the team was not changed.' };
          if (!jira.updateFields) return noFields();
          await jiraWrites(jira).updateFields!(op.key, { set: { [field.id]: op.team ? op.team.id : null } }, write);
          return done(this.d, op, op.team ? `set the team of ${op.key} to ${op.team.name}` : `took the team off ${op.key}`);
        }
        case 'createTicket':
          return await this.createTicket(op, write.runId);
        case 'updateTicket':
          return await this.updateTicket(op, write);
        case 'createEpic':
          return await this.createEpic(op, write.runId);
        case 'createComponent': {
          if (!jira.createComponent) return { kind: 'refused', reason: 'This Jira connection cannot add components, so nothing was written.' };
          try {
            const made = await jiraWrites(jira).createComponent!(op.project, op.name, write);
            this.d.trace?.(`[jobs-po] created a component in ${op.project}`);
            return { kind: 'written', summary: `created the component ${made.name} in ${op.project}` };
          } catch (err) {
            if (err instanceof JiraForbiddenError || (err instanceof JiraApiError && (err.status === 401 || err.status === 403))) {
              return { kind: 'refused', reason: `Jira did not let you add the component "${op.name}" to ${op.project}: adding components needs the project administrator right. Pick one of the existing components, or ask a project administrator to add it.` };
            }
            throw err;
          }
        }
        case 'close':
          return await this.close(op, write);
        case 'lifecycle':
          if (op.mode === 'statuses') {
            const to = op.add[0];
            if (!to) return { kind: 'refused', reason: 'No status was named for this step.' };
            await jiraWrites(jira).transition(op.key, { name: to }, write);
            if (/review|\bpr\b/i.test(to)) this.d.delivered?.(op.key, 'pr');
            else if (/^(done|closed|resolved|complete|completed)\b/i.test(to.trim())) this.d.delivered?.(op.key, 'closed');
            return done(this.d, op, `moved ${op.key} to ${to}`);
          }
          return await this.update(op, write, { labels: verbs(op.add, op.remove, (x) => x) });
      }
    } catch (err) {
      // A rate limit says how long Jira asked to wait, so a queue can wait exactly that (the write was not applied)
      if (err instanceof RateLimitError) return { kind: 'failed', message: `HTTP 429: Jira's rate limit${err.retryAfterMs !== undefined ? ` (retry after ${Math.ceil(err.retryAfterMs / 1000)} s)` : ''}` };
      return { kind: 'failed', message: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Close a ticket: the workflow transition that leads to a closed status (named for a duplicate when the workflow has one); a duplicate's comment names the original. */
  private async close(op: Extract<PoWriteOp, { kind: 'close' }>, write: { runId: string }): Promise<PoWriteOutcome> {
    const { jira } = this.d;
    const offered = await jira.transitions(op.key);
    const named = (re: RegExp) => offered.find((t) => re.test(t.name) || re.test(t.to ?? ''));
    const pick = (op.how === 'duplicate' ? named(/duplicate/i) : undefined) ?? named(/^(done|closed|resolved|complete|completed)\b/i) ?? named(/(done|closed|resolved)/i);
    if (!pick) return { kind: 'refused', reason: `${op.key}'s workflow has no way to close it from here. Jira offers: ${offered.map((t) => t.name).join(', ') || 'nothing'}. Nothing was changed.` };
    const dup = op.how === 'duplicate';
    const comment = dup ? `Closed as a duplicate of ${op.duplicateOf}.` : undefined;
    // Jira's own way, all three through this writer under the one yes: the comment, the close with the "Duplicate" resolution, the "Duplicate" link to the original. Never faked: a step this Jira
    // cannot take is said in words, and a step that fails AFTER the close is reported, not hidden.
    const notes: string[] = [];
    let resolution: string | undefined;
    if (dup) {
      const names = await jira.resolutions?.().catch(() => undefined);
      resolution = names ? names.find((n) => /^duplicate$/i.test(n.trim())) : 'Duplicate';
      if (names && !resolution) notes.push('this Jira has no "Duplicate" resolution, so it was closed without one; set the resolution in Jira');
    }
    try {
      await jiraWrites(jira).transition(op.key, { id: pick.id }, { ...write, ...(comment ? { comment } : {}), ...(resolution ? { resolution } : {}) });
    } catch (err) {
      if (!resolution || !/resolution/i.test(err instanceof Error ? err.message : String(err))) throw err;
      await jiraWrites(jira).transition(op.key, { id: pick.id }, { ...write, ...(comment ? { comment } : {}) });
      notes.push(`the "${pick.name}" step of this workflow does not take a resolution, so it was closed without "Duplicate"; set the resolution in Jira`);
    }
    let linked = false;
    if (dup && op.duplicateOf) {
      try {
        await jiraWrites(jira).linkIssues(op.key, op.duplicateOf, write, 'Duplicate');
        linked = true;
      } catch (err) {
        notes.push(`the "Duplicate" link to ${op.duplicateOf} could not be made (${(err instanceof Error ? err.message : String(err)).replace(/^HTTP \d{3} [A-Z]+ \S+:\s*/, '')}); link it in Jira`);
      }
    }
    this.d.delivered?.(op.key, 'closed');
    const what = dup ? `closed ${op.key} as a duplicate of ${op.duplicateOf} (${pick.name}${resolution ? `, resolution ${resolution}` : ''}${linked ? ', linked as a duplicate' : ''})` : `closed ${op.key} (${pick.name})`;
    return done(this.d, op, `${what}${notes.length ? `. Note: ${notes.join('; ')}` : ''}`);
  }

  /** ONE new ticket, always to the backlog (no sprint is named). Through `createIssue`, the one create path. */
  private async createTicket(op: Extract<PoWriteOp, { kind: 'createTicket' }>, runId: string): Promise<PoWriteOutcome> {
    const { jira } = this.d;
    if (op.resumed) {
      // An earlier Create of this draft was cut off by a reload: its outcome is unknown. Look first, and take the ticket if it exists.
      const found = await this.findExisting(op.project, op.summary);
      if (found) {
        this.d.trace?.(`[jobs-po] ${op.key} already exists in Jira as ${found}; nothing was written`);
        return { kind: 'written', summary: `found ${found}, which was already created from ${op.key}`, createdKey: found, adopted: true };
      }
    }
    if (op.batchId) {
      // Idempotent per batch, checked against a FRESH Jira read: a ticket of this batch (its `batch-<n>` label) with this summary is never written twice, whatever this
      // window remembers (a reload, a second window, a re-run). When Jira cannot be asked, nothing is written for this ticket: a possible duplicate is worse than a wait.
      const label = batchLabelOf(op.batchId);
      const looked = await this.findInBatch(op.project, label, op.summary);
      if ('failed' in looked) return { kind: 'refused', reason: `Jira could not be asked whether ${op.key} was already created for ${op.batchId} (${looked.failed}), so nothing was written. Try again.` };
      if (looked.key) {
        this.d.trace?.(`[jobs-po] ${op.key} already exists in Jira as ${looked.key} (${label}); nothing was written`);
        return { kind: 'written', summary: `found ${looked.key}, which was already created from ${op.key}`, createdKey: looked.key, adopted: true };
      }
    }
    let epicFields: Record<string, string> | undefined;
    let epicNote: string | undefined;
    if (op.epic) {
      const field = (await jira.fields().catch(() => [])).find((f) => f.name === 'Epic Link');
      if (field) epicFields = { [field.id]: op.epic };
      else epicNote = 'the epic (this Jira has no Epic Link field)';
    }
    // A field the person said to leave out (Jira refused it) is not sent; its text goes into the description so nothing is lost.
    const out = new Set((op.without ?? []).map((x) => x.trim().toLowerCase()));
    const skip = (...names: string[]): boolean => names.some((n) => out.has(n));
    const moved: string[] = [];
    const priority = op.priority && !skip('priority') ? op.priority : undefined;
    if (op.priority && !priority) moved.push(`Priority: ${op.priority}`);
    const batchLabel = op.batchId ? [batchLabelOf(op.batchId)] : [];
    const labels = skip('labels', 'label') ? [] : [...(op.labels ?? []), ...batchLabel];
    if (skip('labels', 'label') && (op.labels?.length || batchLabel.length)) moved.push(`Labels: ${[...(op.labels ?? []), ...batchLabel].join(', ')}`);
    const components = skip('components', 'component') ? [] : (op.components ?? []);
    if (skip('components', 'component') && op.components?.length) moved.push(`Components: ${op.components.join(', ')}`);
    if (op.epic && skip('epic', 'epic link')) {
      epicFields = undefined;
      moved.push(`Epic: ${op.epic}`);
    }
    const left = out.size === 1 ? ['this field', 'it was'] : ['these fields', 'they were'];
    const tail = moved.length ? `\n${moved.map((m) => `- ${m}`).join('\n')}` : ' The text the draft held for it is in the sections above.';
    const note = out.size ? `\n\n## Created without ${[...(op.without ?? [])].join(', ')}\nJira would not take ${left[0]} on create, so ${left[1]} left out of the form.${tail}\n` : '';
    const made = await createIssue(
      { jira, acceptance: this.acceptance },
      {
        projectKey: op.project,
        summary: op.summary,
        description: `${op.description.trimEnd()}${note}`,
        ...(op.issueType ? { issueType: op.issueType } : {}),
        ...(op.criteria?.length ? { criteria: op.criteria } : {}),
        meta: { ...(priority ? { priority } : {}), ...(labels.length ? { labels } : {}), ...(components.length ? { components } : {}) },
        ...(epicFields ? { rawFields: epicFields } : {}),
        ...(op.team !== undefined ? { team: op.team } : {}),
      },
      runId,
    );
    this.d.trace?.(`[jobs-po] created ${made.key} from ${op.key}${made.team ? ` (team ${made.team.name})` : ''}`);
    const leftOut = [...made.leftOut, ...(epicNote ? [epicNote] : [])];
    return { kind: 'written', summary: `created ${made.key}${made.team ? ` (team ${made.team.name})` : ''}`, createdKey: made.key, ...(leftOut.length ? { leftOut } : {}) };
  }

  /**
   * Finish an EXISTING ticket from a draft. A FRESH read of the description the instant before the write (never the one the draft remembers); when the draft says what it was
   * opened from (`basedOn`) and the ticket no longer says that, someone edited it meanwhile and nothing is written. A "PO Research" section the ticket already has is kept.
   * Summary and description only: priority, epic, labels and components are not touched. The intent is never written on its own: the description is the draft's, whose What and Why the person confirmed.
   * When the site keeps its criteria in the Okapya checklist, they are written there (an item whose text is unchanged keeps its tick) and the description carries
   * no criteria section; no checklist, or Jira refuses it: the section in the description, as before.
   */
  private async updateTicket(op: Extract<PoWriteOp, { kind: 'updateTicket' }>, write: { runId: string }): Promise<PoWriteOutcome> {
    const { jira } = this.d;
    const criteria = (op.criteria ?? []).map((c) => c.trim()).filter(Boolean);
    const checklist = criteria.length && jira.updateFields ? (await acceptanceTargets({ jira, acceptance: this.acceptance, team: null })).find((t) => t.checklist) : undefined;
    const raw = await jira.issue(op.key, ['description', ...(checklist ? [checklist.id] : [])]);
    const fields = (raw as { fields?: Record<string, unknown> }).fields;
    const current = typeof fields?.description === 'string' ? stripProvenanceMarker(fields.description) : '';
    const same = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
    if (op.basedOn !== undefined && !same(current, stripProvenanceMarker(op.basedOn))) {
      return { kind: 'refused', reason: `${op.key}'s description changed in Jira since this draft was opened, so nothing was written. Open the draft again from the ticket as it is now.` };
    }
    let inChecklist = false;
    if (checklist) {
      const norm = (t: string): string => t.replace(/\s+/g, ' ').trim().toLowerCase();
      const before = Array.isArray(fields?.[checklist.id]) ? (fields![checklist.id] as unknown[]) : [];
      const ticked = new Set(before.filter(isChecklistObject).filter((i) => i.checked && !i.isHeader).map((i) => norm(i.name)));
      const items = checklistItems(criteria).map((i) => (ticked.has(norm(i.name)) ? { ...i, checked: true } : i));
      try {
        await jiraWrites(jira).updateFields!(op.key, { set: { [checklist.id]: items } }, write);
        inChecklist = true;
      } catch (err) {
        if (!(err instanceof JiraApiError && err.status === 400)) throw err;
        this.d.trace?.(`[jobs-po] Jira would not set ${checklist.name} on ${op.key}; the criteria go in the description`);
      }
    }
    let description = criteria.length && !inChecklist ? withCriteriaSection(op.description, criteria) : op.description.trimEnd();
    const research = poResearchOf(current);
    if (research && !description.includes('## PO Research')) description = withResearchSection(description, research);
    await jiraWrites(jira).editIssue(op.key, { summary: op.summary, description }, write);
    this.d.trace?.(`[jobs-po] updated ${op.key} from ${op.draftId}`);
    return { kind: 'written', summary: `updated ${op.key} from ${op.draftId}${inChecklist ? `, its acceptance criteria in ${checklist!.name}` : ''}`, createdKey: op.key };
  }

  private async createEpic(op: Extract<PoWriteOp, { kind: 'createEpic' }>, runId: string): Promise<PoWriteOutcome> {
    const { jira } = this.d;
    const nameField = (await jira.fields().catch(() => [])).find((f) => f.name === 'Epic Name');
    const made = await createIssue(
      { jira, acceptance: this.acceptance },
      { projectKey: op.project, summary: op.name, description: `An epic made while writing ${op.key} in J.O.B.S.`, issueType: 'Epic', ...(nameField ? { fields: { [nameField.id]: op.name } } : {}) },
      runId,
    );
    this.d.trace?.(`[jobs-po] created the epic ${made.key}`);
    return { kind: 'written', summary: `created the epic ${made.key}`, createdKey: made.key };
  }

  /** A ticket of this batch (its label) with exactly this summary, by a fresh read. `failed` when Jira could not answer. Read-only. */
  private async findInBatch(project: string, label: string, summary: string): Promise<{ key?: string } | { failed: string }> {
    try {
      const safe = summary.replace(/["\\]/g, ' ');
      const page = await this.d.jira.search({ jql: `project = ${project} AND labels = "${label}" AND summary ~ "${safe}" ORDER BY created DESC`, fields: ['summary'], maxResults: 25 });
      const hit = page.issues.find((i) => String(((i.fields as Record<string, unknown> | undefined) ?? {}).summary ?? '').trim() === summary.trim());
      return hit ? { key: String(hit.key) } : {};
    } catch (err) {
      return { failed: err instanceof Error ? err.message.slice(0, 120) : 'no answer' };
    }
  }

  /** A ticket of this project the person reported lately with exactly this summary (read-only). */
  private async findExisting(project: string, summary: string): Promise<string | undefined> {
    try {
      const safe = summary.replace(/["\\]/g, ' ');
      const page = await this.d.jira.search({ jql: `project = ${project} AND reporter = currentUser() AND created >= -3d AND summary ~ "${safe}" ORDER BY created DESC`, fields: ['summary'], maxResults: 10 });
      const hit = page.issues.find((i) => String(((i.fields as Record<string, unknown> | undefined) ?? {}).summary ?? '').trim() === summary.trim());
      return hit ? String(hit.key) : undefined;
    } catch {
      return undefined;
    }
  }

  private async update(op: PoWriteOp, write: { runId: string }, update: Record<string, unknown[]>): Promise<PoWriteOutcome> {
    if (!this.d.jira.updateFields) return noFields();
    await jiraWrites(this.d.jira).updateFields!(op.key, { update }, write);
    return done(this.d, op, `changed the ${op.kind === 'lifecycle' ? 'lifecycle labels' : op.kind} of ${op.key}`);
  }
}

/** The "PO Research" section of a description (its heading to the next heading), or undefined. */
function poResearchOf(description: string): string | undefined {
  const lines = description.split(String.fromCharCode(10));
  const at = lines.findIndex((l) => /^\s*(?:#{1,6}\s+|h[1-6]\.\s+)PO Research\s*$/i.test(l.trimEnd()));
  if (at < 0) return undefined;
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) if (/^\s*(?:#{1,6}\s+|h[1-6]\.\s+)\S/.test(lines[i]!)) { end = i; break; }
  return lines.slice(at, end).join(String.fromCharCode(10)).trim();
}

const verbs = <T>(add: readonly string[], remove: readonly string[], shape: (x: string) => T): unknown[] => [...add.map((x) => ({ add: shape(x) })), ...remove.map((x) => ({ remove: shape(x) }))];

const noFields = (): PoWriteOutcome => ({ kind: 'refused', reason: 'This Jira connection cannot change fields, so nothing was written.' });

function done(d: JiraPoWriterDeps, op: PoWriteOp, summary: string): PoWriteOutcome {
  d.trace?.(`[jobs-po] wrote ${op.kind} on ${op.key}`); // never the text
  return { kind: 'written', summary };
}
