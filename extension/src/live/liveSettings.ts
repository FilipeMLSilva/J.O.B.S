// Every `jobs.*` setting that used to be read ONCE (at activation) is read through here, at the moment it is used, so a
// change in Settings is the value the next call sees: no "Developer: Reload Window". vscode-free: the editor passes a `ConfigPort`
// over `workspace.getConfiguration`, a test passes a plain object and changes it between two calls.

import { DEFAULT_FOCUSED_MINUTES, DEFAULT_UNFOCUSED_MINUTES } from '../inbox/cadence.js';
import type { FeedSettings } from '../inbox/feedTypes.js';
import { projectMap } from '../projects/projects.js';

export interface ConfigPort {
  /** `section` is `jobs` (or `jobs.git`, ...), `key` the rest of the setting's name. `undefined` = not set. */
  get<T>(section: string, key: string): T | undefined;
}

const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

export class LiveSettings {
  constructor(private readonly cfg: ConfigPort) {}

  /** `jobs.repo`, blank = unset. */
  repo(): string | undefined {
    const v = this.cfg.get<string>('jobs', 'repo')?.trim();
    return v ? v : undefined;
  }

  /** `jobs.github.host`, as written (the host module normalises it). */
  githubHost(): string | undefined {
    return this.cfg.get<string>('jobs', 'github.host');
  }

  /** `jobs.handoff.chatMode`, raw (`chatModeOf` decides what it means). */
  chatMode(): unknown {
    return this.cfg.get<unknown>('jobs', 'handoff.chatMode');
  }

  agentPollSeconds(): number | undefined {
    return positive(this.cfg.get('jobs', 'agentPollIntervalSeconds'));
  }

  agentMaxWaitMinutes(): number | undefined {
    return positive(this.cfg.get('jobs', 'agentMaxWaitMinutes'));
  }

  prsIgnore(): string[] {
    return stringList(this.cfg.get('jobs', 'prs.ignore'));
  }

  ticketsIgnore(): string[] {
    return stringList(this.cfg.get('jobs', 'tickets.ignore'));
  }

  jiraProjectKey(): string {
    return (this.cfg.get<string>('jobs', 'jira.projectKey') ?? '').trim();
  }

  /** The Inbox feed's cadence, sound and project, read at each poll and each timer arm. */
  feed(): FeedSettings {
    return {
      focusedMinutes: this.cfg.get<number>('jobs', 'inbox.focusedMinutes') ?? DEFAULT_FOCUSED_MINUTES,
      unfocusedMinutes: this.cfg.get<number>('jobs', 'inbox.unfocusedMinutes') ?? DEFAULT_UNFOCUSED_MINUTES,
      sound: this.cfg.get<boolean>('jobs', 'inbox.sound') ?? true,
      // With no usual project set, the first project of `jobs.projects` is the board's.
      projectKey: this.jiraProjectKey() || (projectMap()?.configuredProjectKeys()[0] ?? ''),
    };
  }
}
