//

import * as vscode from 'vscode';
import { workspaceCheckouts } from '../../adhoc/workRepoVscode.js';
import { changedInDiff, docsGap, layoutOf } from './docsLayout.js';
import { repoAt } from './docsTicketVscode.js';

export type DocsGap = { known: false; why: string } | { known: true; missing: string[] };

const tail = (repo: string): string => repo.toLowerCase().split('/').slice(-2).join('/');
const checkouts = new Map<string, string | null>();

async function checkoutOf(repo: string): Promise<string | undefined> {
  const want = tail(repo);
  if (checkouts.has(want)) return checkouts.get(want) ?? undefined;
  const dirs = workspaceCheckouts((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath));
  for (const dir of dirs) {
    const name = tail(await repoAt(dir));
    if (!checkouts.has(name)) checkouts.set(name, dir);
  }
  if (!checkouts.has(want)) checkouts.set(want, null);
  return checkouts.get(want) ?? undefined;
}

export async function docsGapOfPr(prDiff: (repo: string, number: number) => Promise<string>, repo: string, number: number): Promise<DocsGap> {
  const dir = await checkoutOf(repo);
  if (!dir) return { known: false, why: `no checkout of ${tail(repo)} is open in this workspace, so its documentation was not checked` };
  const layout = await layoutOf(dir).catch(() => undefined);
  if (!layout) return { known: true, missing: [] };
  const diff = await prDiff(repo, number).catch(() => undefined);
  if (diff === undefined) return { known: false, why: `the diff of #${number} could not be read, so its documentation was not checked` };
  return { known: true, missing: docsGap(layout, changedInDiff(diff)) };
}

/** One line for the person: which documents are out of date, and what to do. */
export function gapMessage(number: number, missing: readonly string[]): string {
  const list = missing.slice(0, 4).join(', ') + (missing.length > 4 ? `, and ${missing.length - 4} more` : '');
  return `#${number} was not marked ready for review: its documentation is not up to date (${list}). Update it in its Dev chat (jobsUpdateDocs), push, then mark it ready.`;
}
