// Completion toasts: a pipeline phase that ends waiting on a human raises one non-modal toast with the action on it
// ("ABC-101 verified: Open PR", "Setup needs a decision"). Derived from the result a run RETURNS, after it has finished,
// so a toast can never be inside a run. In autonomous mode the same events still toast, as information ("ABC-101 PR
// opened #14"). Structural input type on purpose: this folder does not import the pipeline. `vscode`-free.

import { CMD_PRS_DISPATCH_REVIEW, prTarget } from './actions.js';
import type { RaiseInput } from './service.js';
import type { NotifyAction } from './types.js';

/** The fields of a `PipelineLocalResult` this file reads. */
export interface PipelineOutcome {
  kind: string;
  reason?: string;
  detail?: string;
  step?: string;
  stage?: string;
  retries?: number;
  prUrl?: string;
  reused?: boolean;
  notDelivered?: string;
  unverified?: string;
  secrets?: unknown;
  hook?: string;
}

export const CMD_RUN_PIPELINE = 'jobs.devAgent';

/** `https://host/owner/name/pull/14` -> the Inbox item key `host/owner/name#14`. */
export function prItemFromUrl(url: string): string | undefined {
  const m = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  return m ? `${m[1]}/${m[2]}/${m[3]}#${m[4]}` : undefined;
}

function first(text: string | undefined, max = 140): string {
  const line = (text ?? '').split(/\r?\n/).find((l) => l.trim()) ?? '';
  const flat = line.trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

function rerun(key: string, label: string): NotifyAction {
  // Re-running resumes: the branch and its commit are kept, and the run carries on to the push and the pull request.
  return { id: 'run', label, command: CMD_RUN_PIPELINE, args: { ticketKey: key, pipeline: true }, background: true };
}

/**
 */
export function stoppedFor(ticketKey: string, text: string, stage?: string): RaiseInput {
  const key = ticketKey.toUpperCase();
  return {
    type: 'run_stopped',
    item: key,
    title: key,
    text: `${key} stopped${stage ? ` at ${stage}` : ''} and waits for you: ${first(text)}`,
    tone: 'needs_you',
    target: { command: 'jobs.cockpit.select', args: { key }, kind: 'pipeline', item: key },
    actions: [rerun(key, 'Resume')],
  };
}

/** A Direct run escalated to Planned: one tray line (no toast) that names the trigger. */
export function laneFor(ticketKey: string, line: string): RaiseInput {
  const key = ticketKey.toUpperCase();
  return { type: 'status_changed', item: key, title: key, text: `${key}: ${line}`, tone: 'info', toast: false, target: { command: 'jobs.cockpit.select', args: { key }, kind: 'pipeline', item: key } };
}

/** The toast a finished run earns, or undefined when the run already told the person everything (a refusal they just answered). */
export function completionFor(ticketKey: string, r: PipelineOutcome): RaiseInput | undefined {
  const key = ticketKey.toUpperCase();
  const base = { type: 'completion' as const, item: key, title: key };
  const stopped = { type: 'run_stopped' as const, item: key, title: key };
  switch (r.kind) {
    case 'delivered': {
      const item = r.prUrl ? prItemFromUrl(r.prUrl) : undefined;
      const number = item ? /#(\d+)$/.exec(item)?.[1] : undefined;
      const pr = item ? prTarget(item) : undefined;
      const parsed = pr?.args as { repo: string; number: number } | undefined;
      return {
        ...base,
        text: `${key} PR ${number ? `#${number} ` : ''}${r.reused ? 'updated' : 'opened'}${r.prUrl && !number ? `: ${r.prUrl}` : ''}. J.O.B.S never merges it.`,
        tone: 'good_news',
        ...(pr ? { target: pr, item: pr.item } : {}),
        actions: parsed
          ? [{ id: 'dispatch-review', label: 'Dispatch Review', command: CMD_PRS_DISPATCH_REVIEW, args: parsed, background: true, followUp: { normal: `Review draft ready for #${parsed.number}: approve to post`, autonomous: `Review sent for #${parsed.number}` } }]
          : [],
      };
    }
    case 'verified':
      return { ...base, text: `${key} development done and verified${r.notDelivered ? `, not delivered: ${first(r.notDelivered)}` : ''}. Open the PR when you are ready.`, tone: 'needs_you', actions: [rerun(key, 'Open PR')] };
    case 'committed':
      if (r.secrets) return { ...base, text: `${key}: probable secrets were found, so nothing was committed. Remove them, then run it again.`, tone: 'needs_you', actions: [] };
      return { ...base, text: `${key} committed, but not verified${r.unverified ? `: ${first(r.unverified)}` : ''}.`, tone: 'needs_you', actions: [rerun(key, 'Run again')] };
    case 'checks_failed':
      return { ...stopped, text: `${key}: the ${r.stage ?? 'checks'} still fail after ${r.retries ?? 0} retr${r.retries === 1 ? 'y' : 'ies'}. The work stays committed on the branch.`, tone: 'needs_you', actions: [rerun(key, 'Run again')] };
    case 'uncommitted':
      return { ...(/^You declined\b/.test(r.reason ?? '') ? base : stopped), text: `${key} is waiting on you: ${first(r.reason)}`, tone: 'needs_you', actions: [rerun(key, 'Run again')] };
    case 'commit_failed':
      return { ...stopped, text: `${key}: a hook rejected the commit. ${first(r.hook)}`, tone: 'needs_you', actions: [] };
    case 'delivery_failed':
      return { ...stopped, text: `${key}: the ${r.step ?? 'push'} did not go through. ${first(r.detail)}`, tone: 'needs_you', actions: [rerun(key, 'Open PR')] };
    case 'refused': {
      const setup = /checkout|uncommitted|dirty|default branch|stash|switch|branch already|setup/i.test(r.reason ?? '');
      return { ...stopped, text: setup ? `Setup needs a decision for ${key}: ${first(r.reason)}` : `${key} did not start: ${first(r.reason)}`, tone: 'needs_you', actions: [] };
    }
    default:
      return undefined; // not_applied, already_committed: the run's own message covers them
  }
}
