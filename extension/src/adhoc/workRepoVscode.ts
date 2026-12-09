//

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import * as vscode from 'vscode';
import { chatSwitcher } from '../chats/switchVscode.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { askPick } from '../cockpit/pageAskVscode.js';
import type { WorkDirPort } from './engine.js';
import type { CommandRunner } from './ports.js';
import { chooseWorkRepo, countEdits, describeCandidate, personMessages, readChatEdits, readChatSdkSession, sessionIdOf, type RepoCandidate } from './workRepo.js';
import { isIgnoredDir } from '../knowledge/languages.js';

const SKIP = new Set(['node_modules', 'dist', 'out', 'build']);

const isCheckout = (dir: string): boolean => fs.existsSync(path.join(dir, '.git'));

/** Each workspace folder that is a checkout; for one that is not, the checkouts right under it. */
export function workspaceCheckouts(folders: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of folders) {
    if (isCheckout(f)) {
      out.push(f);
      continue;
    }
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(f, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of names) {
      if (!d.isDirectory() || d.name.startsWith('.') || SKIP.has(d.name) || isIgnoredDir(d.name)) continue;
      const dir = path.join(f, d.name);
      if (isCheckout(dir)) out.push(dir);
    }
  }
  return [...new Set(out)];
}

async function inspect(runner: CommandRunner, dir: string, edits: number): Promise<RepoCandidate> {
  const [head, status] = await Promise.all([
    runner.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).catch(() => undefined),
    runner.run('git', ['status', '--porcelain'], { cwd: dir }).catch(() => undefined),
  ]);
  return {
    dir,
    branch: head && head.code === 0 ? head.stdout.trim() : '',
    changes: status && status.code === 0 ? status.stdout.split('\n').filter((l) => l.trim()).length : 0,
    edits,
  };
}

/** Six at a time: a parent folder can hold dozens of checkouts. */
async function inBatches<T, R>(items: readonly T[], size: number, work: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(work))));
  return out;
}

/** VS Code's record of the ad-hoc item's chat (`<user data>/agentSessionData/<id>/session.db`), when its chat is known. */
function sessionDbOfAdhoc(context: vscode.ExtensionContext, adhocId: string | undefined): string | undefined {
  if (!adhocId) return undefined;
  const rec = workLedger()?.get(adhocId);
  const title = rec?.chat ?? rec?.title;
  const id = sessionIdOf(title ? chatSwitcher()?.uriOf(title) : undefined);
  if (!id) return undefined;
  // globalStorage/<extension> -> User -> the editor's user data folder, which holds agentSessionData.
  const userData = path.dirname(path.dirname(path.dirname(context.globalStorageUri.fsPath)));
  return path.join(userData, 'agentSessionData', id, 'session.db');
}

/** The files the ad-hoc item's chat edited (none known: empty). */
async function editsOfAdhoc(context: vscode.ExtensionContext, adhocId: string | undefined): Promise<string[]> {
  const db = sessionDbOfAdhoc(context, adhocId);
  return db ? readChatEdits(db) : [];
}

/**
 */
export async function intentOfAdhoc(context: vscode.ExtensionContext, adhocId: string | undefined): Promise<string[]> {
  const db = sessionDbOfAdhoc(context, adhocId);
  const sdk = db ? await readChatSdkSession(db) : undefined;
  if (!sdk) return [];
  const home = process.env.COPILOT_HOME?.trim() || path.join(os.homedir(), '.copilot');
  const file = path.join(home, 'session-state', sdk, 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  try {
    const lines: string[] = [];
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) if (line.includes('"user.message"')) lines.push(line);
    return personMessages(lines);
  } catch {
    return [];
  } finally {
    stream.destroy();
  }
}

/** `cwd` is the fallback folder (the first workspace folder); `onUse` points the git, gh and pull-request ports at the chosen one. */
export function vsCodeWorkDir(context: vscode.ExtensionContext, runner: CommandRunner, onUse: (dir: string) => void): WorkDirPort {
  return {
    async choose(purpose, adhocId) {
      const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
      const dirs = workspaceCheckouts(folders);
      const edits = countEdits(dirs, await editsOfAdhoc(context, adhocId));
      const candidates = await inBatches(dirs, 6, (d) => inspect(runner, d, edits.get(d) ?? 0));
      const choice = chooseWorkRepo(candidates);
      if (!('ask' in choice)) return choice;
      const picked = await askPick(
        purpose === 'promote' ? 'J.O.B.S: Promote to ticket' : 'J.O.B.S: Re-key ticket',
        choice.ask.map((c) => ({ label: path.basename(c.dir), description: describeCandidate(c), detail: c.dir, value: c.dir })),
        { placeholder: choice.why },
      );
      return picked ? { dir: picked } : { cancelled: true };
    },
    use: onUse,
  };
}
