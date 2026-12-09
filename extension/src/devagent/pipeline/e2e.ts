// The Tests step always writes or updates the unit tests of the change; when the repository has an end-to-end setup it
// also adds or updates the E2E specs for the acceptance criteria, in that framework's own conventions. This file finds the setup from the files a
// repository keeps at its root (read only, never throws). every framework of the shared catalogue (knowledge/e2e.ts). No `vscode` import.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { detectFromCatalog, e2eHint, type CatalogFiles } from '../../knowledge/e2e.js';

/** A framework of the catalogue (knowledge/e2e.ts), by its name. */
export type E2eFramework = string;

export interface E2eSetup {
  framework: E2eFramework;
  /** What gave it away, relative to the repository root ("cypress.config.ts", "e2e/ with detox in package.json"). */
  evidence: string;
  /** Where its specs live, how it runs, its BDD layer and whether it needs a device, for the writer. */
  hint?: string;
  /** It needs a simulator, emulator or device and a built app. */
  device?: boolean;
}

export interface E2eFs {
  list(dir: string): Promise<string[]>;
  read(file: string): Promise<string | undefined>;
  isDir(path: string): Promise<boolean>;
}

export const nodeE2eFs: E2eFs = {
  list: async (dir) => fsp.readdir(dir).catch(() => [] as string[]),
  read: async (file) => fsp.readFile(file, 'utf8').catch(() => undefined),
  isDir: async (path) => (await fsp.stat(path).catch(() => undefined))?.isDirectory() === true,
};

/** The E2E setups of a repository root, each framework once, in the catalogue's order. every framework of knowledge/e2e.ts. */
export async function detectE2e(root: string, fs: E2eFs = nodeE2eFs): Promise<E2eSetup[]> {
  const files: CatalogFiles = {
    has: async (rel) => (await fs.isDir(join(root, rel))) || (await fs.read(join(root, rel))) !== undefined,
    read: (rel) => fs.read(join(root, rel)),
    list: (rel) => fs.list(rel ? join(root, rel) : root),
  };
  const found = await detectFromCatalog(files);
  return found.map((f) => ({ framework: f.spec.name, evidence: f.evidence, hint: e2eHint(f), ...(f.spec.device ? { device: true } : {}) }));
}

/** One line per repository for Progress, Activity and the Validation / commit summary. */
export function e2eLine(repo: string, setups: readonly E2eSetup[]): string {
  return setups.length ? `E2E in ${repo}: ${setups.map((s) => `${s.framework} (${s.evidence})`).join(', ')}` : `no E2E setup in ${repo}`;
}
