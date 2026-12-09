// Where a repo's testing profile lives. J.O.B.S's own storage (per machine: the tools found here), and, when the
// person saves it, the repo's `.jobs/testing.json` (shared with the team and reviewed like code: the stack, the layers, the recipe, how it is tested
// by hand). The repo's file wins for what it says; this machine's probes are always its own. Plain files; the folder access is a port.

import type { TestingProfile, ToolState } from './profile.js';
import type { StackTag } from '../knowledge/testStrategies.js';
import type { TestRecipe } from './recipe.js';
import type { EnvPlan } from './environment.js';

/** One repo's profile as kept: what was detected and probed here, the recipe, and what the person said. */
export interface StoredProfile {
  repo: string;
  /** The checkout it was scanned in. */
  path?: string;
  scannedAt: number;
  profile: TestingProfile;
  /** The validation environment J.O.B.S planned for it (environment.ts). */
  plan?: EnvPlan;
  recipe?: TestRecipe;
  /** The person's own account of how the repo is tested when nothing is automated (the checklist's "how to check it"). */
  manual?: string;
  /** A Confluence page the person linked for how to test it. */
  confluence?: string;
  /** The last dry run of the recipe on this machine. */
  tried?: { at: number; ok: boolean; detail: string };
  /** The stacks the catalogue sees (knowledge/testStrategies.ts) and its tools on this machine: the Testing agent's strategies come from these. */
  catalogue?: { stacks: StackTag[]; tools: Record<string, { state: ToolState; why?: string }> };
}

/** What `.jobs/testing.json` holds: the shareable part (no machine's probes, no dry run). */
export interface RepoTestingFile {
  version: 1;
  stack: TestingProfile['stack'];
  goal: TestingProfile['goal'];
  layers: TestingProfile['layers'];
  recipe?: TestRecipe;
  manual?: string;
  confluence?: string;
}

export const REPO_FILE = '.jobs/testing.json';

export interface StorePorts {
  read(path: string): Promise<string | undefined>;
  write(path: string, text: string): Promise<void>;
  join(...parts: string[]): string;
}

const fileOf = (repo: string): string => `${repo.replace(/[^A-Za-z0-9._-]+/g, '__')}.json`;

export class ProfileStore {
  constructor(
    private readonly root: string,
    private readonly p: StorePorts,
  ) {}

  async get(repo: string): Promise<StoredProfile | undefined> {
    const text = await this.p.read(this.p.join(this.root, 'testing', fileOf(repo))).catch(() => undefined);
    if (!text) return undefined;
    try {
      const v = JSON.parse(text) as StoredProfile;
      return v && typeof v === 'object' && v.repo && v.profile ? v : undefined;
    } catch {
      return undefined;
    }
  }

  async put(p: StoredProfile): Promise<void> {
    await this.p.write(this.p.join(this.root, 'testing', fileOf(p.repo)), `${JSON.stringify(p, null, 2)}\n`);
  }

  /** The repo's own file, when the team saved one. */
  async repoFile(checkout: string): Promise<RepoTestingFile | undefined> {
    const text = await this.p.read(this.p.join(checkout, REPO_FILE)).catch(() => undefined);
    if (!text) return undefined;
    try {
      const v = JSON.parse(text) as RepoTestingFile;
      return v?.version === 1 ? v : undefined;
    } catch {
      return undefined;
    }
  }

  /** Saves the shareable part into the repo (`.jobs/testing.json`): the person commits it like any file. */
  async saveToRepo(checkout: string, p: StoredProfile): Promise<string> {
    const file: RepoTestingFile = { version: 1, stack: p.profile.stack, goal: p.profile.goal, layers: p.profile.layers, ...(p.recipe ? { recipe: p.recipe } : {}), ...(p.manual ? { manual: p.manual } : {}), ...(p.confluence ? { confluence: p.confluence } : {}) };
    const at = this.p.join(checkout, REPO_FILE);
    await this.p.write(at, `${JSON.stringify(file, null, 2)}\n`);
    return at;
  }
}
