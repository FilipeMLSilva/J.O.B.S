// The Definition of Ready, deterministic, no score. A ticket is Ready to develop only when EVERY line holds; each line is shown with its state in plain words,
// and each open one says how to close it. Pure. The inputs are what the person did (confirmed the intent, overruled a finding with a reason, skipped research with a reason) and
// what research found on the CURRENT text (any later edit of What, Why, the criteria or the edge cases makes the research stale).

import type { Finding, PoTicketText, RunSnapshot } from './types.js';

/** A person's written reason for overruling one finding. An overruled blocker also tags Refine by Devs, so the developers see it. */
export interface Overrule {
  findingId: string;
  reason: string;
  by: string;
  at: number;
  /** The finding's severity when overruled. */
  severity: Finding['severity'];
  title: string;
}

export interface SkippedResearch {
  reason: string;
  by: string;
  at: number;
}

export interface ReadinessInput {
  text: PoTicketText;
  /** The run for this ticket, if any, and whether it was made on the text as it is NOW. */
  run?: { snapshot: RunSnapshot; current: boolean };
  overrules: readonly Overrule[];
  skipped?: SkippedResearch;
}

export interface ReadinessLine {
  id: 'intent' | 'research' | 'blockers' | 'testable' | 'edge-cases' | 'classification' | 'duplicates';
  label: string;
  state: 'ok' | 'open';
  /** Plain words: what holds, or what is open and how to close it. */
  detail: string;
}

export interface Readiness {
  ready: boolean;
  lines: ReadinessLine[];
  /** Findings that are blockers and neither overruled nor gone: Create refuses while there is one. */
  openBlockers: Finding[];
}

const overruled = (o: readonly Overrule[], id: string): boolean => o.some((x) => x.findingId === id && x.reason.trim().length > 0);

export function definitionOfReady(i: ReadinessInput): Readiness {
  const t = i.text;
  const findings = i.run?.snapshot.findings ?? [];
  const open = (f: Finding): boolean => !overruled(i.overrules, f.id);
  const researched = !!i.run && i.run.current && (i.run.snapshot.status === 'done' || i.run.snapshot.status === 'answered-now') && !i.run.snapshot.partial;
  // Skipping needs no reason any more (one given is still shown)
  const skipped = !!i.skipped;
  const lines: ReadinessLine[] = [];

  const thin = (s: string): boolean => s.trim().split(/\s+/).filter(Boolean).length < 3 || s.trim().length < 15;
  const outside = t.intentConfirmed === undefined;
  lines.push(
    t.intentConfirmed === false
      ? { id: 'intent', label: 'What and Why confirmed by you', state: 'open', detail: 'Confirm What and Why yourself. Research can suggest, never write them.' }
      : outside && (thin(t.what) || thin(t.why))
        ? { id: 'intent', label: 'What and Why confirmed by you', state: 'open', detail: `${thin(t.what) && thin(t.why) ? 'What and Why are missing or too thin to say anything' : thin(t.what) ? 'What is missing or too thin to say anything' : 'Why is missing or too thin to say anything'}. Write ${thin(t.what) && thin(t.why) ? 'them' : 'it'} yourself: research can suggest, never write the intent.` }
        : { id: 'intent', label: 'What and Why confirmed by you', state: 'ok', detail: t.intentConfirmed ? 'You confirmed them.' : 'Written on the ticket, and it says something. Read it yourself before you mark it ready.' },
  );

  lines.push(
    researched
      ? { id: 'research', label: 'Research done on the current text', state: 'ok', detail: 'Research ran on the text as it is now.' }
      : skipped
        ? { id: 'research', label: 'Research done on the current text', state: 'ok', detail: i.skipped!.reason.trim() ? `Skipped, with your reason: "${i.skipped!.reason.trim()}". The developers see it.` : 'Skipped. The developers see that it was.' }
        : i.run && !i.run.current
          ? { id: 'research', label: 'Research done on the current text', state: 'open', detail: 'The text changed since research ran. Run it again, or skip it.' }
          : i.run && i.run.snapshot.partial
            ? { id: 'research', label: 'Research done on the current text', state: 'open', detail: 'The last run was partial. Run it again, or skip it.' }
            : { id: 'research', label: 'Research done on the current text', state: 'open', detail: 'Research has not run. Run it, or skip it.' },
  );

  const blockers = findings.filter((f) => f.severity === 'blocker' && open(f));
  lines.push(
    blockers.length === 0
      ? { id: 'blockers', label: 'No open blocker', state: 'ok', detail: findings.some((f) => f.severity === 'blocker') ? 'Every blocker is overruled with a reason, and the developers see each one.' : 'Research found no blocker.' }
      : { id: 'blockers', label: 'No open blocker', state: 'open', detail: `${blockers.length} blocker${blockers.length === 1 ? '' : 's'}: ${blockers.map((b) => b.title).join('; ')}. Fix the text, or overrule with a reason (the developers will see it and Refine by Devs is added).` },
  );

  const vague = findings.filter((f) => f.kind === 'untestable-ac' && open(f));
  lines.push(
    t.accs.length === 0
      ? { id: 'testable', label: 'Every criterion can be tested', state: 'open', detail: 'No acceptance criteria are written. Add at least one with an outcome a tester can see.' }
      : vague.length === 0
      ? { id: 'testable', label: 'Every criterion can be tested', state: 'ok', detail: 'No criterion is vague.' }
      : { id: 'testable', label: 'Every criterion can be tested', state: 'open', detail: `${vague.length} criteri${vague.length === 1 ? 'on is' : 'a are'} vague: ${vague.map((v) => v.title).join('; ')}. Rewrite ${vague.length === 1 ? 'it' : 'them'} with an outcome a tester can see.` },
  );

  const states = t.edgeStates ?? [];
  const unsettled = states.filter((s) => s === 'open' || s === 'inconclusive').length;
  lines.push(
    outside && t.edgeCases.length === 0 && !t.refineByDevs
      ? { id: 'edge-cases', label: 'Every edge case settled, or with the developers', state: 'open', detail: 'No edge cases are written. Write the ones you can think of, or tag Refine by Devs.' }
      : unsettled === 0 || t.refineByDevs
      ? { id: 'edge-cases', label: 'Every edge case settled, or with the developers', state: 'ok', detail: unsettled === 0 ? 'Every edge case is settled.' : 'The unsettled ones go to the developers (Refine by Devs).' }
      : { id: 'edge-cases', label: 'Every edge case settled, or with the developers', state: 'open', detail: `${unsettled} edge case${unsettled === 1 ? ' is' : 's are'} not settled. Settle ${unsettled === 1 ? 'it' : 'them'}, or tag Refine by Devs.` },
  );

  lines.push(
    t.classificationSet === false
      ? { id: 'classification', label: 'Classification set', state: 'open', detail: 'Pick the priority, epic, labels and components, or say none.' }
      : { id: 'classification', label: 'Classification set', state: 'ok', detail: 'It is set.' },
  );

  const dups = findings.filter((f) => (f.kind === 'duplicate' || f.kind === 'already-exists') && open(f));
  lines.push(
    dups.length === 0
      ? { id: 'duplicates', label: 'No unresolved duplicate or already-built', state: 'ok', detail: 'Nothing is a duplicate, or each was looked at.' }
      : { id: 'duplicates', label: 'No unresolved duplicate or already-built', state: 'open', detail: `${dups.map((d) => d.title).join('; ')}. Decide: it is a duplicate, it is different (overrule with a reason), or change the ticket.` },
  );

  return { ready: lines.every((l) => l.state === 'ok'), lines, openBlockers: blockers };
}

/** What Create checks: it may proceed with open should-fix and notes, never with an open blocker. */
export const createRefusal = (r: Readiness): string | undefined => (r.openBlockers.length === 0 ? undefined : `Not created: ${r.openBlockers.length} blocker${r.openBlockers.length === 1 ? '' : 's'} from research ${r.openBlockers.length === 1 ? 'is' : 'are'} open (${r.openBlockers.map((b) => b.title).join('; ')}). Fix the text, or overrule with a reason.`);

/** What Mark backlog ready checks: every line, naming exactly which are open. */
export const markReadyRefusal = (r: Readiness): string | undefined => {
  const open = r.lines.filter((l) => l.state === 'open');
  return open.length === 0 ? undefined : `Not ready yet. Open: ${open.map((l) => `${l.label} (${l.detail})`).join(' ')}`;
};
