// Wires `tunables.json` (tunables.ts) to the central registry (resilience/tunables.ts, and its Rust twin over `tunables/set`).
// A value must be a whole number inside the key's range, else the loader falls back for that key and names it. `vscode`-free.

import { setTunableSource, tunableDef } from '../resilience/tunables.js';
import type { TunableRegistry } from './tunables.js';

export class RegistryTunables implements TunableRegistry {
  private readonly values = new Map<string, number>();
  /** `push` sends the whole override set to the sidecar (`tunables/set` replaces it). */
  constructor(private readonly push: (values: Record<string, number>) => Promise<unknown>) {
    setTunableSource((key) => this.values.get(key));
  }
  has(key: string): boolean {
    return tunableDef(key) !== undefined;
  }
  validate(key: string, value: unknown): true | string {
    const d = tunableDef(key);
    if (!d) return `unknown tunable '${key}'`;
    if (typeof value !== 'number' || !Number.isInteger(value)) return 'must be a whole number';
    if (value < d.min || value > d.max) return `must be between ${d.min} and ${d.max}`;
    return true;
  }
  set(key: string, value: unknown | undefined): void {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value as number);
  }
  /** Tell the sidecar the overrides now in force (call after a load or a reset). */
  async flush(): Promise<void> {
    await this.push(Object.fromEntries(this.values)).catch(() => undefined);
  }
}
