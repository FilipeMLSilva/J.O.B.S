//
// Pure of the editor: the gate registry, the live runs and the Activity are ports.

import { gateOptions } from './gateOptions.js';
import { STEP_LABEL, type GateListener, type PendingGate } from './gates.js';

/** A run of the pipeline started in this window: when it ends, the text it ended with. `chat`: started from its chat (jobsStartPipeline). */
export interface LiveRun {
  end: Promise<string>;
  chat: boolean;
  startedAt: number;
}

/** The runs live in this window, by ticket key, and how many chat tools are following each. One per window (the hub below). */
export class LiveRuns {
  private readonly runs = new Map<string, LiveRun>();
  private readonly followers = new Map<string, number>();

  /** Records a run until its `end` settles. */
  add(key: string, end: Promise<string>, chat: boolean, now = Date.now()): LiveRun {
    const k = key.toUpperCase();
    const run: LiveRun = { end, chat, startedAt: now };
    this.runs.set(k, run);
    void end.then(
      () => this.runs.get(k) === run && this.runs.delete(k),
      () => this.runs.get(k) === run && this.runs.delete(k),
    );
    return run;
  }

  get(key: string): LiveRun | undefined {
    return this.runs.get(key.toUpperCase());
  }

  /** A chat tool waits on this run (its questions go to the chat while it does). Returns the release. */
  follow(key: string): () => void {
    const k = key.toUpperCase();
    this.followers.set(k, (this.followers.get(k) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.followers.get(k) ?? 1) - 1;
      if (n <= 0) this.followers.delete(k);
      else this.followers.set(k, n);
    };
  }

  /** True when the run's questions belong to its chat: it was started there, or a chat tool is following it now. */
  chatOwns(key: string): boolean {
    const k = key.toUpperCase();
    return this.runs.get(k)?.chat === true || (this.followers.get(k) ?? 0) > 0;
  }
}

let hub: LiveRuns | undefined;
/** The window's live runs (created on first use). */
export function liveRuns(): LiveRuns {
  return (hub ??= new LiveRuns());
}

export interface FollowPorts {
  pendingFor(key: string): PendingGate[];
  subscribe(l: GateListener): () => void;
  live(key: string): LiveRun | undefined;
  /** Follower bookkeeping (LiveRuns.follow). */
  hold?(key: string): () => void;
  wait(ms: number): Promise<void>;
  /** Settles when the chat cancelled the tool call: the follow ends at once and lets the run's questions go to the cockpit again. */
  cancelled?: Promise<void>;
  /** Settles when the run moves to another step: the follow answers then (the chat tells the person), instead of at its cap. */
  moved?: Promise<void>;
}

export type FollowOutcome = { kind: 'gate'; gate: PendingGate } | { kind: 'ended'; text: string } | { kind: 'working' } | { kind: 'none' };

/** Waits until the run of `key` asks a question (one already pending answers at once), ends, or `maxMs` passes. Never throws. */
export async function followRun(ports: FollowPorts, key: string, maxMs: number): Promise<FollowOutcome> {
  // An agent's own question (jobsAsk) on the ticket is the agent's to follow, not a step of the run
  const p: FollowPorts = { ...ports, pendingFor: (k) => ports.pendingFor(k).filter((g) => g.step !== 'ask'), subscribe: (l) => ports.subscribe({ ...l, ...(l.onOpen ? { onOpen: (g) => g.step !== 'ask' && l.onOpen!(g) } : {}) }) };
  const pending = p.pendingFor(key);
  if (pending.length > 0) return { kind: 'gate', gate: pending[0]! };
  const run = p.live(key);
  if (!run) return { kind: 'none' };
  const release = p.hold?.(key) ?? (() => undefined);
  let unsubscribe = (): void => undefined;
  try {
    const gate = new Promise<FollowOutcome>((resolve) => {
      unsubscribe = p.subscribe({ onOpen: (g) => g.key.toUpperCase() === key.toUpperCase() && resolve({ kind: 'gate', gate: g }) });
    });
    // A question opened between the first read and the subscription is not missed.
    const late = p.pendingFor(key);
    if (late.length > 0) return { kind: 'gate', gate: late[0]! };
    const ended = run.end.then(
      (text): FollowOutcome => ({ kind: 'ended', text }),
      (err: unknown): FollowOutcome => ({ kind: 'ended', text: `The run stopped: ${err instanceof Error ? err.message : String(err)}` }),
    );
    return await Promise.race([gate, ended, p.wait(maxMs).then((): FollowOutcome => ({ kind: 'working' })), ...(p.cancelled ? [p.cancelled.then((): FollowOutcome => ({ kind: 'working' }))] : []), ...(p.moved ? [p.moved.then((): FollowOutcome => ({ kind: 'working' }))] : [])]);
  } finally {
    unsubscribe();
    release();
  }
}

/** The Activity lines a step added: the lines of `after` that `before` did not have, in order, without the install's raw output. */
export function newActivity(before: string, after: string, max = 30): string[] {
  const seen = new Set(before.split('\n').filter(Boolean));
  const fresh = after
    .split('\n')
    .filter((l) => l && !seen.has(l))
    .filter((l) => !/\binstall output:/.test(l) && !/\[jobs-research-block\]/.test(l));
  return fresh.length > max ? [`(${fresh.length - max} earlier lines are in the cockpit's Activity tab)`, ...fresh.slice(-max)] : fresh;
}

/**
 * What a pipeline tool returns to its chat: what J.O.B.S did since the call, then the question in full (the agent shows it as it is and asks
 * the person), the end of the run, or that it is still working (the agent calls jobsStartPipeline again to keep following, never a new run).
 */
export function stepReport(key: string, out: FollowOutcome, activity: readonly string[], stage?: string, opts: { present?: boolean } = {}): string {
  const did = activity.length ? `What J.O.B.S did for ${key} since your last call (its Activity):\n${activity.map((l) => `- ${l}`).join('\n')}\n\n` : '';
  switch (out.kind) {
    case 'gate': {
      const g = out.gate;
      if (opts.present === false) {
        return [
          `${did}J.O.B.S needs the person for ${key}: the ${STEP_LABEL[g.step]} step (${g.repos.map((r) => r.repo).join(', ') || 'this ticket'}).`,
          `Question: ${g.title.replace(/^J\.O\.B\.S:\s*/, '')}`,
          '',
          `It is on the ticket's card in the J.O.B.S cockpit (Needs input), with its options. Nobody has this chat open, so do not ask it here (no ask_user, no question in text). Call jobsStartPipeline with ticketKey ${key} again right away: it waits for the person's answer (gate ${g.gateId}) and follows the run on from it. If the person opens this chat and writes their answer, pass it with jobsAnswerGate (runId ${g.runId}, gateId ${g.gateId}).`,
        ].join('\n');
      }
      return [
        `${did}J.O.B.S needs the person for ${key}: the ${STEP_LABEL[g.step]} step (${g.repos.map((r) => r.repo).join(', ')}).`,
        `Question: ${g.title.replace(/^J\.O\.B\.S:\s*/, '')}`,
        '',
        'Show the person the text below exactly as it is (for the plan, the whole plan). Then ask with ask_user, offering EXACTLY these options (the buttons of the cockpit\'s card, same words, same order) and room for their own words; do not invent other options, and do not act on the change or run its suites yourself meanwhile:',
        ...gateOptions(g.step, g.repos.length, g.title).map((o) => `- "${o.label}": ${o.action === 'rewind' ? `jobsRewindPipeline ticketKey ${key}, to planning, instructions = the person's words` : o.label === 'Verified externally' ? 'jobsProveCriterion per failing criterion (the check then runs again by itself)' : `jobsAnswerGate choice "${o.label}"${o.words ? ', instructions = the person\'s words' : ''}${o.action === 'approve-subset' ? ', repos = the ones they name' : ''}`} (${o.does})`),
        'Answer with choice = the exact label the person picked; J.O.B.S maps it to the action (do not translate it to approve or decline yourself). Do not ask them again whether you may.',
        '',
        '<<<QUESTION',
        g.message,
        'QUESTION>>>',
        '',
        `Answer with jobsAnswerGate: runId ${g.runId}, gateId ${g.gateId}. That call carries the run on to its next step and returns the next question the same way. The cockpit's Needs-you card can answer it too.`,
      ].join('\n');
    }
    case 'ended':
      return `${did}The dev pipeline run for ${key} ended: ${out.text}`;
    case 'working':
      // The call itself is the watch
      return `${did}J.O.B.S is still working on ${key}${stage ? ` (at ${stage})` : ''}. Tell the person where it stands in one line, then call jobsStartPipeline with ticketKey ${key} again right away to keep following it: it does not start a second run, and it answers the moment the run moves to another step, asks, or ends. Never wait with sleep, a timer or a polling loop. Do nothing else meanwhile: do not run its suites, install tools or look for causes yourself, and do not ask the person anything; the run asks when it needs them.`;
    case 'none':
      return `${did}No dev pipeline run is live for ${key} in this window.`;
  }
}
