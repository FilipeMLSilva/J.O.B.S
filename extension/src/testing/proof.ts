// The proof a run carries forward. What ran (each suite, its result), what the environment needed (a
// simulator booted, a mock server started), the artifacts the suites left (screenshots, videos, reports, kept outside the worktree with their
// SHA-256), and how each acceptance criterion was decided. The PR body shows it when the PR is made; at the merge, the person may have J.O.B.S
// attach the files to the Jira ticket with one "Verified by J.O.B.S" comment. Pure: the files and Jira are ports.

import type { Level } from './profile.js';
import type { SuiteConfig } from '../devagent/pipeline/checkTools.js';

export interface ProofArtifact {
  repo?: string;
  /** Where the suite left it, relative to the repo. */
  rel: string;
  /** The kept copy (outside the worktree, which is removed after the merge). */
  file: string;
  sha256: string;
  bytes: number;
  kind: 'image' | 'video' | 'report' | 'other';
}

export interface SuiteResult {
  repo?: string;
  command: string;
  kind: string;
  status: string;
  detail?: string;
}

export interface ProofBundle {
  key: string;
  runId: string;
  at: number;
  suites: SuiteResult[];
  prepared: string[];
  artifacts: ProofArtifact[];
  criteria: { acc: string; met: boolean; reason: string; by?: string; text?: string; attested?: ProofAttestation[] }[];
  /** What the change also addresses beyond its criteria, and whether a test covers it. */
  beyond?: { what: string; tested?: boolean }[];
  pr?: string;
  /** When the files went to Jira (once). */
  attachedAt?: number;
  /** The files Jira holds (set with `attachedAt`); the comment is written after, and `commentedAt` says it was. Files attached and no `commentedAt`: the comment is offered again. */
  attachedNames?: string[];
  commentedAt?: number;
}

/**
 *how a criterion was shown beyond the test suites. `hand`: a person checked it; `outside`: recorded evidence (a CI
 * run, a file, a link, J.O.B.S's run record); `probe`: the Testing agent showed it on this machine (a local sandbox, a served app, a device).
 */
export interface ProofAttestation {
  how: 'hand' | 'outside' | 'probe';
  /** One sentence, in the words of who showed it. */
  what: string;
  /** A link or a run record reference, when there is one. */
  ref?: string;
}

/** What the pipeline session reaches through one port (the host wires it to J.O.B.S storage and the scan's profiles). */
export interface TestingPort {
  /** Before a repo's suites: the recipe's environment steps; `stop` ends what they left running. */
  prepare(root: string, repo: string | undefined): Promise<{ notes: string[]; stop: () => void | Promise<void> }>;
  /** After them: the artifacts the suites left since `since`, copied out of the worktree. */
  collect(root: string, repo: string | undefined, since: number, key: string, runId: string): Promise<ProofArtifact[]>;
  /** The level Setup's scan found for the run's repos (the lowest); undefined when never scanned. */
  level(repos: readonly (string | undefined)[]): Promise<{ level: Level; repo: string; manual?: string; confluence?: string; cost?: string } | undefined>;
  /** What the Testing agent is given about a repository's tooling (its probed tools, the environment planned, the recipe), one line each. Scans it first when it never was. */
  tooling?(root: string, repo: string | undefined): Promise<string[]>;
  /** The stack catalogue's strategies for the repository (ready here, blocked by a missing tool), one line each. */
  strategies?(root: string, repo: string | undefined): Promise<{ ready: string[]; blocked: string[] }>;
  /** The E2E suites of a repository's proven environment (its recipe passed a dry run here), run with the configured ones. Absent: none. */
  suites?(repo: string | undefined): Promise<SuiteConfig[]>;
  /** Phase 4: a Validation the person did by hand (no agentic E2E proved it). */
  handValidated(repos: readonly (string | undefined)[], key: string, minutes: number): Promise<void>;
  /** The run's proof, kept for the PR and the merge. */
  keep(bundle: ProofBundle): Promise<void>;
}

export const kindOfArtifact = (rel: string): ProofArtifact['kind'] =>
  /\.(png|jpe?g|gif|webp)$/i.test(rel) ? 'image' : /\.(mp4|mov|webm)$/i.test(rel) ? 'video' : /\.(html?|xml|json|txt|md|xcresult)$/i.test(rel) ? 'report' : 'other';

const size = (b: number): string => (b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/** The PR body's "Test results" and "Proof" sections (none when the run has no evidence). */
export function proofSections(e: Pick<ProofBundle, 'suites' | 'prepared' | 'artifacts'> | undefined, key: string): string[] {
  if (!e || (!e.suites.length && !e.artifacts.length)) return [];
  const out: string[] = [];
  if (e.suites.length) {
    out.push('## Test results', '', '| Suite | Layer | Result |', '|---|---|---|');
    for (const s of e.suites) out.push(`| ${s.repo ? `${s.repo}: ` : ''}\`${s.command.replace(/\|/g, '\\|')}\` | ${s.kind} | ${s.status}${s.detail ? `: ${s.detail.replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 160)}` : ''} |`);
    if (e.prepared.length) out.push('', `Environment: ${e.prepared.join('; ')}.`);
    out.push('');
  }
  if (e.artifacts.length) {
    out.push('## Proof', '', `What the suites left on this change (kept by J.O.B.S; attached to ${key} in Jira when the PR is merged):`, '');
    for (const a of e.artifacts.slice(0, 30)) out.push(`- ${a.kind === 'image' ? 'Screenshot' : a.kind === 'video' ? 'Video' : 'Report'}: \`${a.repo ? `${a.repo}/` : ''}${a.rel}\` (${size(a.bytes)}, sha256 \`${a.sha256.slice(0, 12)}\`)`);
    if (e.artifacts.length > 30) out.push(`- and ${e.artifacts.length - 30} more`);
    out.push('');
  }
  return out;
}

const ATTEST_WORDS: Readonly<Record<ProofAttestation['how'], string>> = { hand: 'checked by hand', outside: 'shown outside the run', probe: 'shown on a local run' };

/**
 * The one Jira comment that goes with the attached files (Markdown; Jira gets it as wiki, an image as itself).the outcome and the pull request first; each criterion in its own words with its result and, only when something
 * beyond the test suites showed it, how (by hand, outside evidence, a local run); where it ran; the screenshots. Suites that passed are left to the pull request.
 */
export function verifiedComment(b: ProofBundle, attached: readonly string[]): string {
  const all = b.criteria.length > 0 && b.criteria.every((c) => c.met);
  const prLinks = (b.pr ?? '').split(/,\s*/).filter(Boolean).map((u) => {
    const n = /\/pull\/(\d+)/.exec(u)?.[1];
    return `[Pull request${n ? ` #${n}` : ''}](${u})`;
  }).join(', ');
  const one = (x: string, n: number): string => x.replace(/\s+/g, ' ').trim().slice(0, n).replace(/[.\s]+$/, '');
  const lines = [`**${b.key}: ${b.criteria.length ? (all ? 'done and verified' : 'done, not fully verified') : 'done'}**${prLinks ? `. ${prLinks}.` : ''}`];
  if (b.criteria.length) {
    lines.push('', '**Acceptance criteria**');
    for (const c of b.criteria) {
      const text = one((c.text ?? '').replace(/^ACC-\d+:\s*/, ''), 300);
      // a proof kept before has only who showed it
      const shown = [
        ...(c.attested ?? []).map((a) => `${ATTEST_WORDS[a.how]}${a.how === 'hand' ? ` ${one(a.what, 200)}` : `: ${one(a.what, 300)}`}${a.ref && /^https?:/.test(a.ref) ? ` ([link](${a.ref}))` : ''}`),
        ...(!c.attested && c.by ? [`shown by ${c.by}${c.reason ? `: ${one(c.reason, 200)}` : ''}`] : []),
      ];
      const result = c.met ? `Met${shown.length ? `; ${shown.join('; ')}` : ''}.` : `Not verified${c.reason ? `: ${one(c.reason, 200)}` : ''}.`;
      lines.push(`- **${c.acc}**${text ? ` ${text}.` : ''} _${result}_`);
    }
  }
  if (b.beyond?.length) lines.push('', '**Also addressed**', ...b.beyond.map((x) => `- ${one(x.what, 300)}.${x.tested ? ' Covered by a test.' : ''}`));
  if (b.prepared.length) lines.push('', `**Where it ran:** ${b.prepared.map((p) => one(p, 300)).join('; ')}.`);
  const images = attached.filter((n) => /\.(png|jpe?g|gif|webp)$/i.test(n));
  const others = attached.filter((n) => !images.includes(n));
  if (images.length) lines.push('', '**Screenshots**', '', ...images.map((n) => `![${n}](${n})`));
  if (others.length) lines.push('', `**Attached:** ${others.join(', ')}.`);
  return lines.join('\n').trim();
}

/** The files worth attaching: images and videos first, then reports; at most `max`, within `budget` bytes. */
export function pickAttachments(a: readonly ProofArtifact[], max = 10, budget = 40 << 20): ProofArtifact[] {
  const rank = { image: 0, video: 1, report: 2, other: 3 } as const;
  const out: ProofArtifact[] = [];
  let used = 0;
  for (const x of [...a].sort((p, q) => rank[p.kind] - rank[q.kind])) {
    if (out.length >= max || x.bytes > budget - used || x.kind === 'other') continue;
    out.push(x);
    used += x.bytes;
  }
  return out;
}

/** A text-type artifact: its content can be read and scanned (a report, a log, a page, JSON); an image, a video or a bundle (`.xcresult`) cannot. */
export const isTextArtifact = (rel: string): boolean => /\.(html?|xml|json|txt|md|log|csv)$/i.test(rel);

export interface OutwardScan {
  /** What may be attached: scanned clean, or an image/video that cannot be scanned. */
  attach: ProofArtifact[];
  /** Files a probable secret (or a failed scan) kept off the ticket, with the reason, for the card. */
  blocked: { name: string; reason: string }[];
  /** Files that cannot be scanned (images, videos, bundles): listed on the card for the person to look at. */
  notScannable: string[];
  /** The comment: undefined when clean, else why it is not written. */
  commentBlocked?: string;
}

/**
 * Before the Jira proof consent card, the comment text and every text-type artifact go through the secret scanner (the one the PR path uses). A hit blocks
 * that artifact (or the comment) with the reason on the card, never silently; no scanner, or a scan that fails, blocks too (fail closed). Images and videos cannot be scanned: they stay
 * behind the explicit "Attach" and are named on the card as not scanned. `scan` answers true when it found a probable secret. Pure apart from the ports.
 */
export async function scanOutward(comment: string, picked: readonly ProofArtifact[], scan: ((text: string) => Promise<boolean>) | undefined, read: (a: ProofArtifact) => Promise<string | undefined>): Promise<OutwardScan> {
  const out: OutwardScan = { attach: [], blocked: [], notScannable: [] };
  const hit = async (text: string): Promise<'clean' | 'secret' | 'failed'> => {
    if (!scan) return 'failed';
    try {
      return (await scan(text)) ? 'secret' : 'clean';
    } catch {
      return 'failed';
    }
  };
  const verdict = await hit(comment);
  if (verdict !== 'clean') out.commentBlocked = verdict === 'secret' ? 'the comment contains a probable secret' : 'the comment could not be checked for secrets';
  for (const a of picked) {
    const name = a.rel.split('/').pop() ?? a.rel;
    if (!isTextArtifact(a.rel)) {
      out.notScannable.push(name);
      out.attach.push(a);
      continue;
    }
    const text = await read(a).catch(() => undefined);
    const v = text === undefined ? 'failed' : await hit(text);
    if (v === 'clean') out.attach.push(a);
    else out.blocked.push({ name, reason: v === 'secret' ? 'contains a probable secret' : 'could not be checked for secrets' });
  }
  return out;
}

/** What is still to offer for the Jira ticket: everything (`full`), only the comment (the files are on the ticket, the comment failed), or nothing (`done`). A bundle kept before this (`attachedAt` alone) is done. */
export function proofOffer(b: Pick<ProofBundle, 'attachedAt' | 'attachedNames' | 'commentedAt'>): 'full' | 'comment' | 'done' {
  if (b.commentedAt) return 'done';
  if (b.attachedNames) return 'comment';
  return b.attachedAt ? 'done' : 'full';
}
