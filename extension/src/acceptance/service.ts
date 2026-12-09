// Reads a ticket through J.O.B.S's own Jira client and answers with its story, its acceptance criteria (the chain in extract.ts) and the
// double-check's input. `vscode`-free: the Jira reads, the model and the code context are ports. Read-only: this file has no Jira write.

import { createHash } from 'node:crypto';
import type { JiraField, JiraRawIssue, JiraReadPort } from '../jira/types.js';
import { assembleCriteria, checkerLines, type AssembledCriteria } from './assemble.js';
import type { ConfirmedStore } from './confirmed.js';
import type { DoubleCheckStory, RelatedPr } from './doubleCheck.js';
import { CONFIDENCE, discoverFields, extractAcceptance, type AccDeducer, type AccInput, type AccResult, type CodeIntentSource, type FieldChoice, type FieldValue } from './extract.js';
import { STORY_FIELDS, buildTicketStory, readStoryIssue, type HintInput, type StoryIssue, type TicketStory } from './story.js';

export interface AcceptanceServiceDeps {
  jira: Pick<JiraReadPort, 'fields' | 'issue'>;
  /** `jobs.jira.acceptanceCriteriaField`: an id or a name; empty = look it up. */
  configuredField: () => string | undefined;
  /** The summary-role model for rungs 4-5. Absent = those rungs never run. */
  deducer?: AccDeducer;
  /** What the code and the ticket's intent say, for rung 5. */
  codeIntent?: (issue: StoryIssue) => CodeIntentSource | undefined;
  /** Where a person's confirmation of proposed criteria is kept. Absent = nothing is ever confirmed. */
  confirmed?: ConfirmedStore;
  trace?: (line: string) => void;
}

export interface TicketRead {
  issue: StoryIssue;
  input: AccInput;
  fields: FieldChoice;
}

function customValue(raw: JiraRawIssue, id: string): unknown {
  const nested = (raw.fields && typeof raw.fields === 'object' ? raw.fields : {}) as Record<string, unknown>;
  return raw[id] ?? nested[id];
}

const hashOf = (issue: StoryIssue): string => createHash('sha1').update(`${issue.summary}\u0001${issue.description}`).digest('hex').slice(0, 12);

export class AcceptanceService {
  /** Proposals the person asked for, kept per ticket until its text changes (a model request is not repeated for a re-render). */
  private readonly proposals = new Map<string, { hash: string; acc: AccResult }>();

  constructor(private readonly deps: AcceptanceServiceDeps) {}

  /** Site fields (cached by the client); a failed lookup means "no custom field", never an error. */
  private async siteFields(): Promise<JiraField[]> {
    try {
      return await this.deps.jira.fields();
    } catch (err) {
      this.deps.trace?.(`[jobs-acceptance] the field list could not be read - ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  async read(key: string): Promise<TicketRead> {
    const choice = discoverFields(await this.siteFields(), this.deps.configuredField());
    const wanted = [...choice.acceptance, ...choice.checklist];
    const raw = await this.deps.jira.issue(key, [...STORY_FIELDS, ...wanted.map((f) => f.id)]);
    const issue = readStoryIssue({ key, ...raw });
    const values = (fs: readonly JiraField[]): FieldValue[] => fs.map((f) => ({ id: f.id, name: f.name, value: customValue(raw, f.id) }));
    return {
      issue,
      fields: choice,
      input: { summary: issue.summary, description: issue.description, fields: values(choice.acceptance), checklists: values(choice.checklist) },
    };
  }

  /** The chain. Rungs 4-5 (a model request each) run only with `deduce: true`; an earlier proposal for the same text is reused. */
  async acceptance(key: string, options: { deduce?: boolean } = {}): Promise<{ read: TicketRead; acc: AccResult }> {
    const read = await this.read(key);
    const hash = hashOf(read.issue);
    const code = this.deps.codeIntent?.(read.issue);
    const ports = { ...(this.deps.deducer ? { deducer: this.deps.deducer } : {}), ...(code ? { code } : {}) };
    const base = await extractAcceptance(read.input, {}, {});
    if (base.source !== 'none') return { read, acc: base };
    const sure = await this.deps.confirmed?.get(key).catch(() => undefined);
    if (sure && sure.hash === hash) {
      return { read, acc: { source: sure.source, confidence: CONFIDENCE[sure.source], items: sure.items, via: 'confirmed by you', tried: base.tried, canDeduce: false, confirmed: true } };
    }
    const kept = this.proposals.get(key);
    if (kept && kept.hash === hash) return { read, acc: kept.acc };
    if (!options.deduce) return { read, acc: { ...base, canDeduce: base.canDeduce && this.deps.deducer !== undefined } };
    const acc = await extractAcceptance(read.input, ports, { deduce: true });
    if (acc.source !== 'none') this.proposals.set(key, { hash, acc });
    return { read, acc };
  }

  /** The story, criteria first read from the ticket itself. */
  async story(key: string, hints: HintInput = {}, options: { deduce?: boolean } = {}): Promise<TicketStory> {
    const { read, acc } = await this.acceptance(key, options);
    return buildTicketStory(read.issue, acc, hints);
  }

  /** The double-check's input: the story and its criteria (deterministic rungs, plus a kept proposal). */
  async doubleCheckStory(key: string, relatedPrs: readonly RelatedPr[] = []): Promise<DoubleCheckStory> {
    const { read, acc } = await this.acceptance(key);
    return { key, summary: read.issue.summary, description: read.issue.description, criteria: acc.items, relatedPrs };
  }

  /** The person confirms the proposed (or code-inferred) criteria kept for this ticket. Only then does the checker use them. */
  async confirm(key: string): Promise<{ status: 'confirmed' | 'nothing' | 'unavailable'; count: number }> {
    const store = this.deps.confirmed;
    if (!store) return { status: 'unavailable', count: 0 };
    const read = await this.read(key);
    const kept = this.proposals.get(key);
    const hash = hashOf(read.issue);
    if (!kept || kept.hash !== hash || kept.acc.items.length === 0 || (kept.acc.source !== 'deduced' && kept.acc.source !== 'code')) return { status: 'nothing', count: 0 };
    await store.set(key, { hash, source: kept.acc.source, items: kept.acc.items, at: Date.now() });
    return { status: 'confirmed', count: kept.acc.items.length };
  }

  /** The criteria the pipeline's checker verifies: the SAME assembly the Criteria tab shows (assemble.ts). Never asks the model. */
  async criteriaFor(key: string): Promise<AssembledCriteria & { lines: string[] }> {
    const { read, acc } = await this.acceptance(key);
    const a = assembleCriteria(acc, read.issue.summary, read.issue.type);
    return { ...a, lines: checkerLines(a.items) };
  }
}
