// The window's project map, from `jobs.projects` and the single-instance settings (the primary instance), read at each call so a changed
// setting is used at once. Set first thing at activation: every Jira and Confluence call routes through it.

import * as vscode from 'vscode';
import { ProjectMap, readProjects, setProjectMap, type LegacySettings } from './projects.js';

export function vsCodeProjectMap(): ProjectMap {
  const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('jobs');
  const list = (k: string): string[] => (cfg().get<unknown[]>(k) ?? []).flatMap((v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string' ? [(v as { name: string }).name] : []));
  const legacy = (): LegacySettings => ({
    jiraUrl: cfg().get<string>('jira.url') ?? '',
    jiraProjectKey: cfg().get<string>('jira.projectKey') ?? '',
    poProjects: list('po.projects'),
    boardId: Number(cfg().get<number>('jira.boardId', 0)) || 0,
    repo: cfg().get<string>('repo') ?? '',
    routingRepos: list('routing.repos'),
    confluenceUrl: cfg().get<string>('confluence.url') ?? '',
    confluenceSpaces: list('confluence.spaces'),
  });
  const map = new ProjectMap(() => readProjects(cfg().get<unknown>('projects')), legacy);
  setProjectMap(map);
  return map;
}
