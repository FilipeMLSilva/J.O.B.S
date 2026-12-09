// In-memory ports for the roster tests. Not shipped logic: only the tests import this file.

import * as nodePath from 'node:path';
import type { AgentFsPort } from './agents.js';
import type { BlanketFsPort, BlanketPaths, SettingsPort } from './blanket.js';

/** A fake file system keyed by path with `/` separators. A folder exists when a file lies under it or it was made. */
export class FakeFs implements BlanketFsPort, AgentFsPort {
  files = new Map<string, string>();
  dirs = new Set<string>();

  private norm(p: string): string {
    return p.replace(/\\/g, '/').replace(/\/+$/, '');
  }
  readFile(file: string): string | undefined {
    return this.files.get(this.norm(file));
  }
  writeFile(file: string, text: string): void {
    this.files.set(this.norm(file), text);
  }
  mkdirp(dir: string): void {
    this.dirs.add(this.norm(dir));
  }
  remove(path: string): void {
    const p = this.norm(path);
    this.files.delete(p);
    this.dirs.delete(p);
    for (const k of [...this.files.keys()]) if (k.startsWith(p + '/')) this.files.delete(k);
    for (const k of [...this.dirs]) if (k.startsWith(p + '/')) this.dirs.delete(k);
  }
  readdir(dir: string): string[] {
    const d = this.norm(dir) + '/';
    const names = new Set<string>();
    for (const k of this.files.keys()) if (k.startsWith(d)) names.add(k.slice(d.length).split('/')[0]!);
    for (const k of this.dirs) if (k.startsWith(d)) names.add(k.slice(d.length).split('/')[0]!);
    return [...names].sort();
  }
  exists(p: string): boolean {
    const n = this.norm(p);
    return this.files.has(n) || this.dirs.has(n) || this.readdir(n).length > 0;
  }
  /** Everything, for exact-equality checks. */
  dump(): Record<string, string> {
    return Object.fromEntries([...this.files].sort(([a], [b]) => a.localeCompare(b)));
  }
}

export function posixJoin(...parts: string[]): string {
  return nodePath.posix.join(...parts.map((p) => p.replace(/\\/g, '/')));
}

export function fakePaths(home = '/home/u'): BlanketPaths {
  return { jobsHome: `${home}/.jobs`, join: posixJoin };
}

/** User-level settings in memory. `refuse` makes a key throw, like VS Code does for an unregistered key or a policy. */
export class FakeSettings implements SettingsPort {
  values = new Map<string, unknown>();
  refuse = new Map<string, string>();
  writes: { key: string; value: unknown }[] = [];
  getGlobal(key: string): unknown {
    return this.values.get(key);
  }
  async setGlobal(key: string, value: unknown): Promise<void> {
    const why = this.refuse.get(key);
    if (why) throw new Error(why);
    this.writes.push({ key, value });
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, JSON.parse(JSON.stringify(value)));
  }
  /** A deep copy of every value, for exact-equality checks. */
  snapshot(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(Object.fromEntries([...this.values].sort(([a], [b]) => a.localeCompare(b)))));
  }
}
