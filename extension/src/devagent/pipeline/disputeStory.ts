// The follow-up story's write. It goes through the one Jira writer (`PoWriter.apply`, which sits on the write funnel and keeps its consent check, its
// write-time mode and kill-switch re-check and its approval log): a `createTicket` op for a Story in the finding's ticket's project, carrying the consent text the
// person was shown. A refusal (Dev mode, the kill switch) is returned as "not created" with its reason; this never goes around the writer. `vscode`-free.

import { DISPUTE_STORY_ALLOWANCE } from '../../po/actions/jiraWriter.js';
import type { PoConsent, PoWriter } from '../../po/actions/types.js';
import type { DisputePersonDeps, StoryDraft } from './disputePerson.js';

let seq = 0;

export function createStoryWriter(writer: () => PoWriter | undefined): NonNullable<DisputePersonDeps['createStory']> {
  return async (draft: StoryDraft, consent: PoConsent & { via: 'panel-click' }) => {
    const project = /^([A-Z][A-Z0-9_]*)-\d+$/.exec(draft.ticket)?.[1];
    if (!project) return { ok: false, reason: `${draft.ticket} names no Jira project` };
    const w = writer();
    if (!w) return { ok: false, reason: 'the Jira writer is not ready yet (the PO tools have not finished starting; try again)' };
    try {
      const out = await w.apply({ kind: 'createTicket', key: `dispute-${draft.ticket}-${Date.now().toString(36)}-${(seq += 1)}`, project, summary: draft.summary, description: draft.description, issueType: 'Story' }, consent, DISPUTE_STORY_ALLOWANCE); // the allowance `dispute-story-in-dev`: Dev mode may create this ONE story after the person's yes
      if (out.kind === 'written') return { ok: true, ...(out.createdKey ? { key: out.createdKey } : {}), summary: out.summary };
      return { ok: false, reason: out.kind === 'refused' ? out.reason : out.message };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  };
}
