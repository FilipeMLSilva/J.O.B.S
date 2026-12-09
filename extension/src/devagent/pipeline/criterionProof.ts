//

import { basename } from 'node:path';
import type { CriterionProof } from '../../acceptance/marks.js';
import { isTestPath } from '../../knowledge/languages.js';
import { isE2ePath } from './checkTools.js';
import type { JournalEntry, JournalRead } from './runJournal.js';

export type ProofKind = CriterionProof['kind'];
export const PROOF_KINDS: readonly ProofKind[] = ['run', 'ci', 'file', 'link', 'note'];
/** What an AI may give: evidence code checks. */
export const AI_KINDS: readonly ProofKind[] = ['run', 'ci'];

export interface CiRun {
  conclusion: string;
  name: string;
  headSha?: string;
  url: string;
  completedAt?: string;
}

export interface ProofPorts {
  /** The ticket's run records, newest first, read and verified. */
  journals(key: string): { path: string; read: JournalRead }[];
  /** A CI run by its address (a GitHub Actions run or a check run), or why it could not be read. */
  ci?(url: string): Promise<CiRun | { error: string }>;
  /** A file's SHA-256 and size, or undefined when it cannot be read. */
  file?(path: string): Promise<{ sha256: string; bytes: number } | undefined>;
  now(): number;
}

export interface ProofInput {
  key: string;
  by: 'ai' | 'person';
  who: string;
  kind: ProofKind;
  ref: string;
  what: string;
}

const hhmmss = (iso: string): string => iso.slice(11, 19);

/** A run record entry by `<runId>#<seq>` (or `#<seq>` / `<seq>`: the latest record). */
export function findEntry(ref: string, records: readonly { path: string; read: JournalRead }[]): { entry: JournalEntry; record: { path: string; read: JournalRead } } | undefined {
  const t = ref.trim();
  const cut = t.lastIndexOf('#');
  const seqText = cut >= 0 ? t.slice(cut + 1) : t;
  if (!/^\d+$/.test(seqText)) return undefined;
  const seq = Number(seqText);
  const runId = cut > 0 ? t.slice(0, cut).trim() : undefined;
  const pool = runId ? records.filter((r) => r.read.entries[0]?.runId === runId || basename(r.path).startsWith(runId)) : records.slice(0, 1);
  for (const record of pool) {
    const entry = record.read.entries.find((e) => e.seq === seq);
    if (entry) return { entry, record };
  }
  return undefined;
}

/** The checked proof, or why it is not one. */
export async function checkProof(i: ProofInput, ports: ProofPorts): Promise<{ ok: true; proof: CriterionProof } | { ok: false; reason: string }> {
  const what = i.what.replace(/\s+/g, ' ').trim();
  const ref = i.ref.trim();
  if (!PROOF_KINDS.includes(i.kind)) return { ok: false, reason: `kind must be one of ${PROOF_KINDS.join(', ')}` };
  if (i.by === 'ai' && !AI_KINDS.includes(i.kind)) return { ok: false, reason: `an AI's proof must be evidence J.O.B.S can check itself: a run record entry (kind run, ref <runId>#<seq>) or a CI run (kind ci, ref its address). A ${i.kind} is not checkable, so the person has to give it` };
  if (what.length < 12) return { ok: false, reason: 'say what was tested and how it came out (what), in a sentence' };
  const base = { by: i.by, who: i.who, kind: i.kind, ref, what: what.slice(0, 400), at: ports.now() };
  switch (i.kind) {
    case 'run': {
      const records = ports.journals(i.key);
      const hit = findEntry(ref, records);
      if (!hit) return { ok: false, reason: `no entry ${ref} in the run records of ${i.key} (give <runId>#<seq>, as the run record shows it)` };
      const { entry, record } = hit;
      if (!record.read.intact) return { ok: false, reason: `the run record ${basename(record.path)} was changed after it was written (its hash chain is broken), so it proves nothing` };
      if (entry.kind !== 'command') return { ok: false, reason: `entry ${entry.seq} is a ${entry.kind}, not a command that ran` };
      const d = entry.data as { command?: string; cwd?: string; code?: number; timedOut?: boolean };
      if (d.timedOut || d.code !== 0) return { ok: false, reason: `\`${d.command ?? ''}\` at entry ${entry.seq} ${d.timedOut ? 'timed out' : `exited ${String(d.code)}`}: it did not pass` };
      // An AI's run proof is a test command (a `git status` or a lint proves no criterion); where it ran and when are kept, and checked against this run's roots and last write
      if (i.by === 'ai' && !TEST_COMMAND.test(d.command ?? '')) return { ok: false, reason: `\`${d.command ?? ''}\` at entry ${entry.seq} is not a test command, so it proves no criterion (give the entry of the suite that ran the test)` };
      const evidenceAt = Date.parse(entry.at);
      return { ok: true, proof: { ...base, ...(Number.isFinite(evidenceAt) ? { evidenceAt } : {}), ...(d.cwd ? { cwd: d.cwd } : {}), ref: `${entry.runId}#${entry.seq}`, checked: `run record ${entry.runId} entry #${entry.seq}: \`${d.command ?? ''}\` exited 0 at ${hhmmss(entry.at)}; the record's hash chain holds` } };
    }
    case 'ci': {
      if (!/^https?:\/\/\S+\/(actions\/runs|runs|checks)\b/.test(ref)) return { ok: false, reason: 'ref must be the address of a CI run (…/actions/runs/<id> or a check run …/runs/<id>)' };
      if (!ports.ci) return { ok: false, reason: 'GitHub cannot be read in this window, so the CI run cannot be checked' };
      const run = await ports.ci(ref);
      if ('error' in run) return { ok: false, reason: `the CI run could not be read: ${run.error}` };
      if (run.conclusion !== 'success') return { ok: false, reason: `the CI run "${run.name}" concluded ${run.conclusion || 'nothing yet (still running)'}, not success` };
      return { ok: true, proof: { ...base, ref: run.url || ref, checked: `CI run "${run.name}" concluded success${run.completedAt ? ` at ${run.completedAt}` : ''}${run.headSha ? ` on commit ${run.headSha.slice(0, 10)}` : ''}, read from GitHub` } };
    }
    case 'file': {
      const f = ports.file ? await ports.file(ref) : undefined;
      if (!f) return { ok: false, reason: `the file ${ref} cannot be read` };
      return { ok: true, proof: { ...base, sha256: f.sha256, checked: `file ${basename(ref)} (${Math.max(1, Math.round(f.bytes / 1024))} KB), SHA-256 ${f.sha256.slice(0, 16)}…, kept as given; attested by the person` } };
    }
    case 'link':
      if (!/^https?:\/\/\S+$/.test(ref)) return { ok: false, reason: 'ref must be an http(s) address' };
      return { ok: true, proof: { ...base, checked: 'a link the person gave; J.O.B.S did not open it: attested by the person' } };
    case 'note':
      if (what.length < 25) return { ok: false, reason: 'say what you tested, where, and what you saw (a sentence or two)' };
      return { ok: true, proof: { ...base, ref: '', checked: "the person's own account of what they tested; attested by the person" } };
  }
}

/** The checker's reason is about what it could not SEE (the result, the output, the run), not about the code. */
export const UNSEEN_REASON = /\b(can(?:no|')t|could ?n[o']t|cannot|unable to|no way to|not able to)\b[^.]{0,40}\b(see|verify|confirm|tell|observe|read|access|determine)\b|\b(no|without|not|lacks?) (?:any )?(?:visible |shown )?(?:evidence|output|result|proof|log|report|record)\b|\bnot (?:shown|visible|provided|available)\b/i;

/** A criterion that is about a test (a spec, a suite, a test that runs). */
export const NAMES_TEST = /\b(tests?|specs?|suites?|cypress|playwright|jest|vitest|detox|e2e|end-to-end)\b|\.cy\.[jt]sx?\b|\.(?:spec|test)\.[jt]sx?\b/i;

/** A test left skipped, focused or pending. */
const SKIPPED = /\b(?:describe|context|it|test|suite)\.(?:skip|only|todo)\s*\(|(?<![\w.])x(?:it|describe|context|test)\s*\(|(?<![\w.])f(?:it|describe|context)\s*\(/;
/** A command that runs only some specs (then its output has to name the test). */
const FILTERED = /\s(?:--spec|-s|--grep|-g|-t|--testNamePattern|--test-name-pattern|--project)\b/;
const E2E_COMMAND = /\b(e2e|cypress|playwright|detox|wdio|maestro|integration)\b/i;
const TEST_COMMAND = /\b(test|tests|jest|vitest|mocha|pytest|spec|e2e|cypress|playwright|detox|go test|cargo test|gradle|xcodebuild)\b|\btest:/i;

export interface AutoProofInput {
  /** The criteria the checker found unmet, with its reason. */
  unmet: { acc: string; text: string; reason: string }[];
  /** The changed test files of the change, whole. */
  tests: { path: string; content: string }[];
  /** This run's record. */
  record?: { path: string; read: JournalRead };
  /** The ticket's other run records: a suite that passed in an earlier run on this same change (after `since`) counts too. */
  records?: readonly { path: string; read: JournalRead }[];
  /** Commands before this time ran on an older change. */
  since: number;
  now: number;
}

/**
 * J.O.B.S's own proof for criteria the checker failed only because it could not see the result: a criterion about a test, a changed test file of that kind
 * (end-to-end or not) with no skip / only / pending left in it, and a command of this run, after the change's last write, that ran that kind of suite and exited
 * 0, its output naming the test or the suite run whole (no spec filter). The record's chain must hold. Nothing else is proven here.
 */
export function autoProofs(i: AutoProofInput): { acc: string; proof: CriterionProof }[] {
  const recs = [...(i.record ? [i.record] : []), ...(i.records ?? []).filter((r) => r.path !== i.record?.path)].filter((r) => r.read.intact);
  if (!recs.length) return [];
  const out: { acc: string; proof: CriterionProof }[] = [];
  const commands = recs.flatMap((r) => r.read.entries).filter((e) => e.kind === 'command' && Date.parse(e.at) >= i.since).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  for (const u of i.unmet) {
    if (!NAMES_TEST.test(u.text) || !UNSEEN_REASON.test(u.reason)) continue;
    const e2e = /\b(cypress|playwright|detox|e2e|end-to-end)\b|\.cy\./i.test(u.text);
    const tests = i.tests.filter((t) => (e2e ? isE2ePath(t.path) : isTestPath(t.path) || isE2ePath(t.path)) && !SKIPPED.test(t.content));
    let found: { test: string; entry: JournalEntry; named: boolean } | undefined;
    for (const t of tests) {
      const name = basename(t.path);
      for (const e of commands) {
        const d = e.data as { command?: string; code?: number; timedOut?: boolean; output?: string };
        const cmd = d.command ?? '';
        if (d.code !== 0 || d.timedOut || !(e2e ? E2E_COMMAND : TEST_COMMAND).test(cmd)) continue;
        const named = (d.output ?? '').includes(name) || cmd.includes(name);
        if (named || !FILTERED.test(` ${cmd}`)) {
          found = { test: t.path, entry: e, named };
          break;
        }
      }
      if (found) break;
    }
    if (!found) continue;
    const d = found.entry.data as { command?: string };
    const { at: when } = found.entry;
    const ranAt = hhmmss(when);
    out.push({
      acc: u.acc,
      proof: {
        by: 'jobs',
        who: 'J.O.B.S, from its run record',
        kind: 'run',
        ref: `${found.entry.runId}#${found.entry.seq}`,
        what: `${found.test} ran and passed in \`${d.command ?? ''}\`, and is not skipped`,
        checked: `run record ${found.entry.runId} entry #${found.entry.seq}: \`${d.command ?? ''}\` exited 0 at ${ranAt}, after the change's last edit; ${found.named ? `its output names ${basename(found.test)}` : 'it ran the whole suite (no spec filter)'}; ${basename(found.test)} has no skip, only or pending left; the record's hash chain holds. The checker had said: ${u.reason.slice(0, 160)}`,
        at: i.now,
      },
    });
  }
  return out;
}

/** A test suite of the ticket's run records that passed in `root` after `since` (the change's last edit): the evidence it ran on this same change. */
export interface PassedSuite {
  command: string;
  at: string;
  ref: string;
}

/**
 * Every test command of the ticket's run records (intact chains only) that exited 0 in this
 * checkout after the change's files were last written, newest first, one per command.
 */
export function passedSince(records: readonly { path: string; read: JournalRead }[], root: string, since: number): PassedSuite[] {
  const out: PassedSuite[] = [];
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
  for (const r of records) {
    if (!r.read.intact) continue;
    for (const e of r.read.entries) {
      if (e.kind !== 'command') continue;
      const d = e.data as { command?: string; cwd?: string; code?: number; timedOut?: boolean };
      if (d.code !== 0 || d.timedOut || !d.command || !TEST_COMMAND.test(d.command) || norm(d.cwd ?? '') !== norm(root) || Date.parse(e.at) < since) continue;
      out.push({ command: d.command, at: e.at, ref: `${e.runId}#${e.seq}` });
    }
  }
  out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return out.filter((s, i) => out.findIndex((x) => x.command === s.command) === i);
}
