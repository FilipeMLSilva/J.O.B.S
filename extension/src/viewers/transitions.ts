// Jira transition names vary between workflows, so they are never guessed. `jobs.jira.transitions` maps a step to the names
// the workflow uses (`start` = ["In Progress", "Start Progress"]); the transitions Jira offers the ticket right now come from
// the Jira client's transitions read; the first configured name that is on offer (ignoring case) is the one. When none matches, the person
// is asked ONCE which transition means that step, and the answer is remembered in J.O.B.S storage (`viewers-transitions.json`,
// per project and step). Nothing is written until a transition is known. Pure except for the file store.

import { writeFileSyncResilient } from '../resilience/storage.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { JiraTransition } from './jira.js';

export const TRANSITIONS_FILE = 'viewers-transitions.json';
export type TransitionStep = 'start' | 'review' | 'done';
/** What the settings default to when `jobs.jira.transitions` has nothing for the step. */
export const DEFAULT_TRANSITION_NAMES: Readonly<Record<TransitionStep, readonly string[]>> = {
  start: ['In Progress', 'Start Progress'],
  review: ['In Review', 'Code Review', 'Ready for Review', 'Review'],
  done: ['Done', 'Close Issue', 'Closed', 'Resolve Issue', 'Resolved'],
};

export interface TransitionMemory {
  recall(project: string, step: TransitionStep): string | undefined;
  remember(project: string, step: TransitionStep, name: string): void;
}

export class FileTransitionMemory implements TransitionMemory {
  constructor(private readonly dir: string) {}

  private load(): Record<string, string> {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, TRANSITIONS_FILE), 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  recall(project: string, step: TransitionStep): string | undefined {
    const v = this.load()[`${project}:${step}`];
    return typeof v === 'string' && v.length > 0 ? v : undefined;
  }

  remember(project: string, step: TransitionStep, name: string): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileSyncResilient('viewers transitions', path.join(this.dir, TRANSITIONS_FILE), JSON.stringify({ ...this.load(), [`${project}:${step}`]: name }));
    } catch {
      // Remembering is a convenience; losing it only asks again.
    }
  }
}

export class MemoryTransitionMemory implements TransitionMemory {
  private readonly map = new Map<string, string>();
  recall(project: string, step: TransitionStep): string | undefined {
    return this.map.get(`${project}:${step}`);
  }
  remember(project: string, step: TransitionStep, name: string): void {
    this.map.set(`${project}:${step}`, name);
  }
}

export type TransitionChoice = { kind: 'matched'; transition: JiraTransition; via: 'setting' | 'remembered' } | { kind: 'unknown'; available: JiraTransition[] };

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The configured names win (in their order), then what the person chose before. Never a guess from Jira's list order. */
export function chooseTransition(step: TransitionStep, available: readonly JiraTransition[], configured: Readonly<Record<string, readonly string[]>>, remembered: string | undefined): TransitionChoice {
  const names = configured[step] && configured[step]!.length > 0 ? configured[step]! : DEFAULT_TRANSITION_NAMES[step];
  for (const name of names) {
    const hit = available.find((t) => same(t.name, name));
    if (hit) return { kind: 'matched', transition: hit, via: 'setting' };
  }
  if (remembered) {
    const hit = available.find((t) => same(t.name, remembered));
    if (hit) return { kind: 'matched', transition: hit, via: 'remembered' };
  }
  return { kind: 'unknown', available: [...available] };
}

export function projectOf(key: string): string {
  return key.split('-')[0] ?? key;
}
