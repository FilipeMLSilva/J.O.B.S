// M3: renders the harness pages for dark and light and saves PNGs with a local
// headless browser (Edge or Chrome; no network is used, the pages load only
// the bundled fonts from disk). Run: `npm run ui:capture`.
// Output: extension/test-output/ui/<view>-<theme>.png plus the HTML it shot.
// Dev tooling only: never bundled, never in the VSIX.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { allHarnessViews, HARNESS_THEMES, harnessPage, harnessViews } from './harness.js';
import { findBrowser, removeOwnTempDir, withBrowserLock } from './measure.js';

const OUT = path.resolve(__dirname, '..', '..', 'test-output', 'ui');

/** Sidebar views are shot at a real sidebar width; editor panels at a panel width. */
function sizeFor(id: string): { w: number; h: number } {
  if (id === 'settings') return { w: 860, h: 1500 };
  if (id.startsWith('mechanism')) return { w: 1000, h: 4200 };
  if (id.startsWith('wizard')) return { w: 1000, h: 1300 };
  return id.startsWith('pipeline') ? { w: 320, h: 560 } : { w: 760, h: 640 };
}

async function main(): Promise<void> {
  const browser = findBrowser();
  if (!browser) throw new Error('no local Chrome/Edge found; set JOBS_BROWSER to its path');
  fs.mkdirSync(path.join(OUT, 'html'), { recursive: true });
  const written: string[] = [];
  const shots = (await allHarnessViews()).flatMap((view) => HARNESS_THEMES.map((theme) => ({ view, theme })));
  // The same pipeline view at a narrow sidebar, to show the text following its pane.
  const narrow = harnessViews().filter((v) => v.id === 'pipeline-working' || v.id === 'pipeline-needs-decision');
  const jobs = [
    ...shots.map(({ view, theme }) => ({ id: view.id, view, theme, ...sizeFor(view.id) })),
    ...narrow.flatMap((view) => HARNESS_THEMES.map((theme) => ({ id: `${view.id}-narrow`, view, theme, w: 220, h: 420 }))),
  ];
  for (const job of jobs) {
    const name = `${job.id}-${job.theme}`;
    const htmlPath = path.join(OUT, 'html', `${name}.html`);
    const pngPath = path.join(OUT, `${name}.png`);
    // Headless Chromium will not make a window narrower than ~500px, so the page is
    // pinned to the width being simulated; the rest of the shot is the page background.
    const page = harnessPage(job.view, job.theme).replace('</head>', `<style>html { width: ${job.w}px; }</style>
</head>`);
    fs.writeFileSync(htmlPath, page);
    fs.rmSync(pngPath, { force: true });
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-ui-')); // one profile per shot
    const result = withBrowserLock(() => spawnSync(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        `--user-data-dir=${profile}`,
        '--force-device-scale-factor=2',
        `--window-size=${Math.max(job.w, 500)},${job.h}`,
        '--virtual-time-budget=3000',
        `--screenshot=${pngPath}`,
        pathToFileURL(htmlPath).toString(),
      ],
      { stdio: 'ignore', timeout: 60_000 },
    ));
    removeOwnTempDir(profile);
    if (!fs.existsSync(pngPath)) throw new Error(`no screenshot for ${name} (browser exit ${result.status})`);
    written.push(pngPath);
  }
  for (const p of written) console.log(p);
  console.log(`captured ${written.length} PNGs in ${OUT}`);
}

void main();
