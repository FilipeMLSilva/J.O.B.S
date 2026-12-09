// The research STEP, shared by the three consumers (Dev pipeline, refine, Review dispatch). One call: gather under the
// profile's caps and timeout, trace the blocks (titles, refs, flags, sizes; never the text) and return the fenced text for the prompt.
// With no sources (and no extra blocks) it does nothing and returns '' so the prompt is exactly the old one. It never throws.
// `sources` is a FACTORY called once per run, so the caller can wrap a port (for example the Jira read) in a per-run memo there.

import { forTicket } from '../projects/projects.js';
import { fenceResearch, gatherResearch, researchLine, traceLines, type ResearchSummary } from './gather.js';
import { resolveProfile, type ResearchProfile, type ResearchProfileId } from './profiles.js';
import type { ResearchBlock, ResearchSource, ResearchTicket } from './sources.js';

export interface ResearchStepDeps {
  profile: ResearchProfileId | ResearchProfile;
  /** Called once per run. */
  sources: () => readonly ResearchSource[];
  /** Blocks the caller already has (the Review profile's criteria). They go through the same order, caps and fence. */
  extraBlocks?: () => Promise<ResearchBlock[]> | ResearchBlock[];
  trace: (line: string) => void;
  signal?: AbortSignal;
}

export interface ResearchOutcome {
  /** The fenced prompt text; '' when there is nothing to add. */
  text: string;
  blocks: ResearchBlock[];
  summary: ResearchSummary;
  /** "Research: 3 comments, 2 links (truncated)" for the Activity tab; '' when the step did not run. */
  line: string;
}

const NOTHING: ResearchOutcome = { text: '', blocks: [], summary: { counts: {}, chars: 0, flags: {}, failed: [], timedOut: [] }, line: '' };

/** On the ticket's own Jira and Confluence instance. */
export function runResearch(deps: ResearchStepDeps, ticket: ResearchTicket): Promise<ResearchOutcome> {
  return forTicket(ticket.key, () => runResearchHere(deps, ticket));
}

async function runResearchHere(deps: ResearchStepDeps, ticket: ResearchTicket): Promise<ResearchOutcome> {
  try {
    const profile = typeof deps.profile === 'string' ? resolveProfile(deps.profile) : deps.profile;
    const sources = deps.sources();
    const extra = (await deps.extraBlocks?.()) ?? [];
    if (sources.length === 0 && extra.length === 0) return NOTHING;
    const carried: ResearchSource = { id: 'carried', gather: async () => extra };
    const { blocks, summary } = await gatherResearch(extra.length > 0 ? [...sources, carried] : sources, ticket, {
      totalMaxChars: profile.totalMaxChars,
      perSourceMaxChars: profile.perSourceMaxChars,
      timeoutMs: profile.timeoutMs,
      sourceMaxChars: profile.sourceMaxChars,
      allow: profile.sources,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    const line = researchLine(summary);
    for (const l of traceLines(blocks)) deps.trace(l);
    deps.trace(`[jobs-research] ${line}`);
    return { text: fenceResearch(blocks, profile.totalMaxChars), blocks, summary, line };
  } catch {
    return NOTHING;
  }
}
