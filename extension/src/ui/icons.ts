//

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Stroke and dot colours VS Code's own light and dark icons use. */
export const ICON_SVG = {
  light: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="#424242" stroke-width="1.5"/><circle cx="12" cy="12" r="3.2" fill="#424242"/></svg>',
  dark: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="#C5C5C5" stroke-width="1.5"/><circle cx="12" cy="12" r="3.2" fill="#C5C5C5"/></svg>',
} as const;

/** The two icon files: the installed extension's when it has them, else J.O.B.S's storage copy (written when missing or different). */
export function iconFiles(extensionDir: string, storageDir: string): { light: string; dark: string } {
  const pick = (variant: 'light' | 'dark'): string => {
    const name = `jobs-${variant}.svg`;
    const shipped = path.join(extensionDir, 'media', name);
    if (fs.existsSync(shipped)) return shipped;
    const own = path.join(storageDir, 'icons', name);
    try {
      if (!fs.existsSync(own) || fs.readFileSync(own, 'utf8') !== ICON_SVG[variant]) {
        fs.mkdirSync(path.dirname(own), { recursive: true });
        fs.writeFileSync(own, ICON_SVG[variant]);
      }
    } catch {
      // Not writable: the shipped path is the best there is.
      return shipped;
    }
    return own;
  };
  return { light: pick('light'), dark: pick('dark') };
}
