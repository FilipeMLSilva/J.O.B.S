//
// The central registry is resilience/tunables.ts (and `tunables/set` for the Rust twin); registryTunables.ts adapts it to the
// `TunableRegistry` interface below. `MemoryTunables` remains as a test stand-in.

import * as fs from 'node:fs';
import * as nodePath from 'node:path';

export const TUNABLES_FILE = 'tunables.json';

/** The smallest interface the loader needs from the central registry. */
export interface TunableRegistry {
  /** Does the registry know this key (a deterministic constant that can be tuned)? */
  has(key: string): boolean;
  /** Is `value` acceptable for `key` (type, range)? A reason when not. */
  validate(key: string, value: unknown): true | string;
  /** Override `key` with `value`; `undefined` restores the built-in. Read at call time by every consumer. */
  set(key: string, value: unknown | undefined): void;
}

export interface TunableWarning {
  key: string;
  problem: string;
}

export interface TunablesReport {
  /** The keys now overridden by the file. */
  applied: string[];
  warnings: TunableWarning[];
}

/** A stand-in registry: knows whatever keys it is given, validates with the given checks, and keeps the overrides in memory. */
export class MemoryTunables implements TunableRegistry {
  private readonly values = new Map<string, unknown>();
  constructor(private readonly checks: Record<string, (value: unknown) => true | string> = {}) {}
  has(key: string): boolean {
    return key in this.checks;
  }
  validate(key: string, value: unknown): true | string {
    return this.checks[key]?.(value) ?? `unknown tunable '${key}'`;
  }
  set(key: string, value: unknown | undefined): void {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
  }
  /** The value in force: the override, else the fallback. */
  get<T>(key: string, fallback: T): T {
    return this.values.has(key) ? (this.values.get(key) as T) : fallback;
  }
}

/** The file Expose writes: no value is set, so every built-in applies until a key is added. */
export const TUNABLES_STUB = {
  _about:
    'Constants of the deterministic code (timeouts, retry counts, caps, cadences, patterns, budgets), read live: save this file and a change applies at once, no restart. Add "key": value pairs. An invalid or unknown value is ignored for that key only, the built-in applies, and a warning names the key.',
};

export class TunablesLoader {
  private applied = new Set<string>();
  private lastWarned = '';
  constructor(
    private readonly registry: TunableRegistry,
    private readonly warn: (message: string) => void,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  /** Read `<root>/tunables.json` and apply it. A missing file means no overrides; an unreadable one keeps every built-in. */
  load(root: string): TunablesReport {
    const file = nodePath.join(root, TUNABLES_FILE);
    const warnings: TunableWarning[] = [];
    let values: Record<string, unknown> = {};
    if (fs.existsSync(file)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the file must hold one JSON object of "key": value pairs');
        values = parsed as Record<string, unknown>;
      } catch (err) {
        warnings.push({ key: TUNABLES_FILE, problem: `${err instanceof Error ? err.message : String(err)}; every built-in value applies` });
      }
    }
    const next = new Set<string>();
    for (const [key, value] of Object.entries(values)) {
      if (key.startsWith('_')) continue; // `_about` and other notes
      if (!this.registry.has(key)) {
        warnings.push({ key, problem: `unknown tunable '${key}'; ignored` });
        continue;
      }
      const verdict = this.registry.validate(key, value);
      if (verdict !== true) {
        this.registry.set(key, undefined);
        warnings.push({ key, problem: `${verdict}; the built-in value applies for this key` });
        continue;
      }
      this.registry.set(key, value);
      next.add(key);
    }
    // A key that was overridden before and is gone (or invalid) now goes back to its built-in.
    for (const key of this.applied) if (!next.has(key)) this.registry.set(key, undefined);
    this.applied = next;
    const report = { applied: [...next].sort(), warnings };
    this.tell(report);
    return report;
  }

  /** Back to the built-ins: live mode ended, or the exposure was cleared. */
  reset(): void {
    for (const key of this.applied) this.registry.set(key, undefined);
    this.applied = new Set();
    this.lastWarned = '';
  }

  private tell(r: TunablesReport): void {
    const key = JSON.stringify(r.warnings);
    if (r.warnings.length > 0 && key !== this.lastWarned) {
      this.lastWarned = key;
      this.warn(`J.O.B.S: ${TUNABLES_FILE} has ${r.warnings.length === 1 ? 'a value' : `${r.warnings.length} values`} it cannot use: ${r.warnings.map((w) => `${w.key}: ${w.problem}`).join(' | ')}`);
    } else if (r.warnings.length === 0) this.lastWarned = '';
    if (r.applied.length > 0) this.log(`[jobs-tunables] applied live: ${r.applied.join(', ')}`);
  }
}
