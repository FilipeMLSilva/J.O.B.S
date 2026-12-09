// The VS Code side of `githubHost.ts`: the one shared DefaultHost, reading `jobs.github.host` and asking gh which host it is signed in to.

import * as vscode from 'vscode';
import { liveSettings } from './live/liveSettingsVscode.js';
import { authStatusOnly, DefaultHost, detectSignedInHost } from './githubHost.js';
import { NodeCommandRunner } from './wizard/nodePorts.js';

let shared: DefaultHost | undefined;

/** One DefaultHost for the whole extension, so detection runs once and every path that builds a repo reference agrees. */
export function vsCodeDefaultHost(): DefaultHost {
  const runner = authStatusOnly(new NodeCommandRunner());
  shared ??= new DefaultHost({
    setting: () => liveSettings.githubHost(),
    repo: () => liveSettings.repo(),
    detect: () => detectSignedInHost(runner),
  });
  return shared;
}
