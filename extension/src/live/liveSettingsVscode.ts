// The `vscode` side of liveSettings.ts. Never imported by a test.

import * as vscode from 'vscode';
import { LiveSettings } from './liveSettings.js';

/** The one LiveSettings of the extension: every call reads `workspace.getConfiguration` afresh. */
export const liveSettings = new LiveSettings({
  get: <T>(section: string, key: string): T | undefined => vscode.workspace.getConfiguration(section).get<T>(key),
});

/** The first workspace folder, read when used (it changes when a folder is added, removed or swapped; no reload). */
export const workspaceCwd = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

/** `jobs.repo`, for `new GhRepoResolver(runner, cwd, configuredRepo, host)`: a function, so the resolver reads it at each call. */
export const configuredRepo = (): string | undefined => liveSettings.repo();
