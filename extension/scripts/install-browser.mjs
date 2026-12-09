#!/usr/bin/env node
// Installs the lab's pinned headless browser (chrome-headless-shell) into extension/.cache/browsers/.
// Dev/test tooling only: the UI measurement gate uses it so it never depends on the desktop browser.
// One-time network download at dev setup; nothing at runtime, never shipped in the VSIX.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILD_ID = '154.0.8037.92';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CACHE_DIR = path.join(EXT, '.cache', 'browsers');

export async function ensureBrowser() {
  const { Browser, install, detectBrowserPlatform, computeExecutablePath } = await import('@puppeteer/browsers');
  const platform = detectBrowserPlatform();
  const opts = { browser: Browser.CHROMEHEADLESSSHELL, buildId: BUILD_ID, cacheDir: CACHE_DIR, platform };
  const exe = computeExecutablePath(opts);
  if (fs.existsSync(exe)) return exe;
  console.log(`[deps] pinned headless browser missing: downloading chrome-headless-shell ${BUILD_ID}`);
  return (await install(opts)).executablePath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureBrowser().then((p) => console.log(`[deps] headless browser: ${p}`), (e) => { console.error(`[deps] browser install failed: ${e.message}`); process.exit(1); });
}
