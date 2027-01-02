// "the record is paused" as one small file in J.O.B.S's storage: every window reads it, and it is still there after a restart.

import * as fs from 'node:fs';
import * as path from 'node:path';

export function pauseMark(dir: string, log: (message: string) => void = () => undefined): { get(): boolean; set(paused: boolean): boolean } {
  const file = path.join(dir, 'record-paused');
  return {
    get: () => fs.existsSync(file),
    set: (paused) => {
      try {
        if (paused) {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file, '');
        } else fs.rmSync(file, { force: true });
        return true;
      } catch (err) {
        log(`the pause could not be kept for other windows: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
  };
}
