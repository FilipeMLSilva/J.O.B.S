//
// A repository with no documentation structure gets no document piecemeal from a change's docs step. Instead J.O.B.S offers ONE ticket
// dedicated to setting the documentation up; the run of that ticket documents every source of the repository (`establish`), and from then
// on every change upholds the structure (the docs step is mandatory where one exists). This file: the ticket's text, and the record of which
// ticket is a repository's documentation ticket. Pure, but for the record's file.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { parseRepoRef } from '../../repoRef.js';
import type { TicketDraft } from '../../viewers/handoff.js';

/** The repository's name for the person and the record: `owner/name` from its origin, else its folder's name. */
export function repoNameOf(originUrl: string | undefined, folder: string): string {
  const ref = originUrl ? parseRepoRef(originUrl.trim()) : undefined;
  return ref ? `${ref.owner}/${ref.repo.replace(/\.git$/i, '')}` : folder;
}

/** The documentation ticket, standing on its own like any ticket J.O.B.S creates (why, what, edge cases, criteria). */
export function docsTicketDraft(repo: string): TicketDraft {
  return {
    title: `Set up the documentation of ${repo}`,
    story: `As a developer or product owner working on ${repo}, I want every source file documented in one place, so that anyone can understand what the code does and why without reading it first.`,
    why: `${repo} has no documentation structure, so its documentation cannot be kept up to date as it changes, and what the code does lives only in the code and in people's heads. Once the structure exists, every change J.O.B.S makes in ${repo} updates the documents of the files it touches before its pull request opens.`,
    what: [
      `One document per source file, with a technical part for engineers and a plain-language part for product owners and testers`,
      `The documents live next to the code (under docs/generated/) and are reviewed in the pull request like the code`,
      `From then on, a change to a source file updates its document before the change's pull request opens`,
    ],
    edgeCases: [
      `A large repository: the documents are written over several runs of this ticket (a few files per run, to keep the cost small); the ticket is done when every source file has one`,
      `Tests, generated, vendored and build files: not documented`,
      `Documentation the repository already has that mirrors the source folders: kept and upheld instead of replaced`,
      `A probable secret in a generated document: that document is not committed and the run says so`,
      `Hand-written guides that do not mirror the sources (README, how-tos): left as they are`,
    ],
    criteria: [
      `Every documentable source file of ${repo} has its own document`,
      `Each document explains what its file does in plain language as well as technically`,
      `A later change to a source file updates its document before that change's pull request opens`,
    ],
  };
}

interface Entry {
  /** The documentation ticket, once created. */
  key?: string;
  createdAt?: number;
}

/** Which ticket is each repository's documentation ticket (`<storage>/docs-tickets.json`). */
export class DocsTicketStore {
  private readonly file: string;

  constructor(storagePath: string) {
    this.file = join(storagePath, 'docs-tickets.json');
  }

  private async read(): Promise<Record<string, Entry>> {
    try {
      const v = JSON.parse(await fsp.readFile(this.file, 'utf8')) as { repos?: Record<string, Entry> };
      return v.repos && typeof v.repos === 'object' ? v.repos : {};
    } catch {
      return {};
    }
  }

  /** Every documentation ticket, by its key (upper case): the repository it documents. */
  async byKey(): Promise<Map<string, string>> {
    return new Map(Object.entries(await this.read()).flatMap(([repo, e]) => (e.key ? [[e.key.toUpperCase(), repo] as [string, string]] : [])));
  }

  async ticketOf(repo: string): Promise<string | undefined> {
    return (await this.read())[repo.toLowerCase()]?.key;
  }

  async isDocsTicket(key: string, repo: string): Promise<boolean> {
    return (await this.ticketOf(repo))?.toUpperCase() === key.toUpperCase();
  }

  async record(repo: string, key: string, now = Date.now()): Promise<void> {
    const repos = await this.read();
    repos[repo.toLowerCase()] = { key: key.toUpperCase(), createdAt: now };
    await fsp.mkdir(join(this.file, '..'), { recursive: true });
    await fsp.writeFile(this.file, `${JSON.stringify({ version: 1, repos }, null, 2)}\n`, 'utf8');
  }
}
