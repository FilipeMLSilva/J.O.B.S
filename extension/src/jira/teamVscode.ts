// The team lookup every create path uses (jira/team.ts), over `jobs.jira.teams` and the learned mapping kept in the global state (per Jira host and project).

import * as vscode from 'vscode';
import { configureTeams, type TeamSetting } from './team.js';

export function wireTeams(context: vscode.ExtensionContext): void {
  configureTeams({
    setting: () => vscode.workspace.getConfiguration('jobs').get<TeamSetting>('jira.teams'),
    memory: context.globalState,
    trace: (line) => console.log(line),
  });
}
