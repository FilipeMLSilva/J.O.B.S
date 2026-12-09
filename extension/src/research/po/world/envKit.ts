// Builds a `ResearchEnv` over the research world (a real temporary worktree, the fake Jira and Confluence). Test/rig code.

import { ResearchWorkspace } from '../codeAccess.js';
import { DEFAULT_CAPS, emptyFacts, type ResearchEnv, type SourceCaps } from '../sourceKit.js';
import type { ResearchWorld } from './researchWorld.js';

export interface WorldEnv {
  env: ResearchEnv;
  workspace: ResearchWorkspace;
  close(): Promise<string[]>;
}

export async function worldEnv(world: ResearchWorld, o: { token?: boolean; caps?: Partial<SourceCaps>; confluence?: boolean } = {}): Promise<WorldEnv> {
  const workspace = new ResearchWorkspace({ runner: world.runner });
  const repo = await workspace.open(world.known[0]!, { refresh: true });
  const env: ResearchEnv = {
    ticket: world.ticket,
    repos: [repo],
    jira: world.jira,
    ...(o.confluence === false ? {} : { confluence: { reader: world.confluence, spaces: ['SHOP'], hasToken: () => o.token !== false } }),
    facts: emptyFacts(),
    reports: {},
    caps: { ...DEFAULT_CAPS, ...(o.caps ?? {}) },
  };
  return { env, workspace, close: () => workspace.closeAll() };
}
