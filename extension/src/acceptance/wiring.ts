// The ports the acceptance chain and the double-check need, made from J.O.B.S's real pieces: the role model path (`models/ask.ts`), git for
// the light code look, and a file for the double-check cache. `vscode`-free (the editor part is acceptanceVscode.ts), so a test drives
// every adapter with a fake sidecar and a temp folder.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RoleAsk } from '../models/ask.js';
import { firstJsonObject } from '../viewers/modelAsk.js';
import { lookAtRepo, type CodeLook, type DoubleCheckCache, type DoubleCheckModel, type DoubleCheckResult, type RelatedPr, type RepoFiles } from './doubleCheck.js';
import { parseDeducedCriteria, type AccDeducer, type CodeIntentSource } from './extract.js';
import type { StoryIssue } from './story.js';

/** Rungs 4-5: the summary-role model proposes criteria. `undefined` when it cannot (the chain then records the rung as empty). */
export function roleDeducer(role: RoleAsk, trace?: (line: string) => void): AccDeducer {
  return {
    async deduce({ summary, description, context }) {
      const a = await role.ask(
        'acc-deduce',
        { STORY_BLOCK: `${summary}\n\n${description}`.trim(), CONTEXT_BLOCK: context || '(none)' },
        { maxValueChars: 3000 },
      );
      if (!a.ok) {
        trace?.(`[jobs-acceptance] the model proposed nothing (${a.status}): ${a.message}`);
        return undefined;
      }
      return parseDeducedCriteria(a.text, firstJsonObject);
    },
  };
}

/** The double-check's one model pass. */
export function roleDoubleCheckModel(role: RoleAsk): DoubleCheckModel {
  return {
    async ask(vars) {
      const a = await role.ask('double-check', vars, { maxValueChars: 6000 });
      return a.ok ? { ok: true, text: a.text } : { ok: false, message: a.message };
    },
  };
}

// --- git for the light code look --------------------------------------------------------------------------------------------

function git(cwd: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve) => {
    // No console window: `windowsHide`. A failing git (not a repo, no match) is an empty answer, never an error.
    execFile('git', args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

/** `git ls-files` and `git grep -l` over the workspace folder. */
export class GitRepoFiles implements RepoFiles {
  constructor(private readonly cwd: () => string | undefined) {}

  async files(): Promise<string[]> {
    const cwd = this.cwd();
    if (!cwd) return [];
    return (await git(cwd, ['ls-files', '-z']))
      .split('\0')
      .map((f) => f.trim())
      .filter(Boolean);
  }

  async grep(term: string, limit: number): Promise<string[]> {
    const cwd = this.cwd();
    if (!cwd || !/^[A-Za-z0-9_.-]{3,64}$/.test(term)) return [];
    const out = await git(cwd, ['grep', '-l', '-i', '-I', '-F', '-e', term]);
    return out
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter(Boolean)
      .slice(0, limit);
  }
}

export function gitCodeLook(cwd: () => string | undefined): CodeLook {
  const repo = new GitRepoFiles(cwd);
  return { look: (terms) => (cwd() ? lookAtRepo(repo, terms) : Promise.resolve(undefined)) };
}

// --- Rung 5: code plus intent --------------------------------------------------------------------------------------------------

/** What the ticket is about beyond its text: the type, the parent, the labels, the work already linked, and the files its words point at. */
export function codeIntentContext(issue: StoryIssue, prs: readonly RelatedPr[], files: readonly string[]): string {
  const lines: string[] = [`Ticket type: ${issue.type}`];
  if (issue.parent) lines.push(`Parent ticket: ${issue.parent}`);
  if (issue.labels.length > 0) lines.push(`Labels: ${issue.labels.join(', ')}`);
  if (prs.length > 0) lines.push('Pull requests that name this ticket:', ...prs.map((p) => `- #${p.number} ${p.title}`));
  if (files.length > 0) lines.push('Files whose names or content match the ticket:', ...files.map((f) => `- ${f}`));
  return lines.length > 1 ? lines.join('\n') : '';
}

export function codeIntentSource(issue: StoryIssue, prs: readonly RelatedPr[], look: CodeLook | undefined, keywords: readonly string[]): CodeIntentSource {
  return {
    async context() {
      const found = look ? await look.look(keywords).catch(() => undefined) : undefined;
      return codeIntentContext(issue, prs, found?.files ?? []);
    },
  };
}

// --- The cache ---------------------------------------------------------------------------------------------------------------

const CACHE_FILE = 'double-check.json';
const CACHE_MAX = 200;

/** Per ticket plus story hash, kept on disk so a reload shows the same answer for an unchanged ticket. */
export class FileDoubleCheckCache implements DoubleCheckCache {
  private readonly file: string;
  private map: Record<string, DoubleCheckResult> | undefined;

  constructor(dir: string) {
    this.file = path.join(dir, CACHE_FILE);
  }

  private load(): Record<string, DoubleCheckResult> {
    if (this.map) return this.map;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, DoubleCheckResult>;
      this.map = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      this.map = {};
    }
    return this.map;
  }

  get(key: string, hash: string): DoubleCheckResult | undefined {
    const hit = this.load()[key];
    return hit && hit.storyHash === hash ? hit : undefined;
  }

  put(result: DoubleCheckResult): void {
    const map = this.load();
    map[result.key] = result;
    const keys = Object.keys(map);
    if (keys.length > CACHE_MAX) for (const k of keys.sort((a, b) => map[a]!.at - map[b]!.at).slice(0, keys.length - CACHE_MAX)) delete map[k];
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(map), 'utf8');
    } catch {
      // The answer is still shown; only its memory is lost.
    }
  }
}
