// C11 (the design notes): the seams for ad-hoc work promoted into the ticket
// pipeline. Same split as live/: pure logic over narrow ports, tested with
// fakes; panel.ts is the only file that imports `vscode`.

import type { CommandRunner } from '../live/ports.js';

export type { CommandRunner };

/** A pull request found for a branch. */
export interface FoundPr {
  number: number;
  url: string;
  title: string;
}

export interface OpenPrRequest {
  repo: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  /** The run this PR belongs to; goes into the provenance marker on the PR body. */
  runId: string;
}

/** Pull requests through `gh`, and the `git push` that has to come first. */
export interface PullRequestPort {
  /** The open PR whose head is `branch`, or `undefined`. */
  find(repo: string, branch: string): Promise<FoundPr | undefined>;
  /** Pushes `branch` (plain, never forced) then opens the PR; returns its URL. */
  open(request: OpenPrRequest): Promise<{ url: string }>;
  /** Changes the title of PR `number`. Used by the re-key. */
  retitle(repo: string, number: number, title: string): Promise<void>;
}

/** The workspace's own git, for the branch the ad-hoc work is on. */
export interface WorkspaceGitPort {
  currentBranch(): Promise<string>;
  /** The repository's default branch name, for example `main`. */
  defaultBranch(repo: string): Promise<string>;
  createBranch(name: string): Promise<void>;
}
