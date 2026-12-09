// Drives the real Settings page in the lab's headless Chrome: clicks a switch, a segmented choice, a stepper, a chip, "Turn all off", the filter and
// "More", and prints the messages the page posted to its host (what a person's clicks would send). Dev tooling only. Run: `node --import tsx scripts/settings-smoke.ts`.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { findBrowser } from '../src/ui/measure.js';
import { harnessPage, harnessViews } from '../src/ui/harness.js';

const OUT = process.env.JOBS_CONFORMANCE_OUT ?? 'test-output\\v210-conformance';
const PROFILE = path.join(process.env.JOBS_CONFORMANCE_PROFILE ?? 'tmp\\v210', 'chrome-profile');

const DRIVER = `

window.addEventListener('load', function () {
  setTimeout(function () {
    var q = function (s) { return document.querySelector(s); };
    var out = {};
    q('[data-key="jobs.dev.allowPushAndPrWithoutAsking"] .pg-tgl').click();
    q('[data-key="jobs.github.mergeMethod"] [data-val="squash"]').click();
    q('[data-key="jobs.agentPollIntervalSeconds"] [data-step="1"]').click();
    q('[data-key="jobs.notify.types.merged"]').click();
    q('[data-key="jobs.models.plan"] [data-val="opus-5.5"]').click();
    q('[data-all-off]').click();
    var inp = q('[data-key="jobs.jira.projectKey"] input.ed'); inp.value = 'XYZ'; inp.dispatchEvent(new Event('change', { bubbles: true }));
    var more = q('[data-key="jobs.chat.model"] [data-more]'); if (more) more.click();
    out.moreOpen = !!(more && !more.closest('.setting').querySelector('.pg-rest').hidden);
    var f = q('#filter'); f.value = 'merge'; f.dispatchEvent(new Event('input', { bubbles: true }));
    out.visible = Array.prototype.slice.call(document.querySelectorAll('.setting')).filter(function (r) { return !r.hidden; }).length;
    out.posted = window.__posted;
    document.title = 'R' + JSON.stringify(out);
  }, 400);
});`;

function main(): void {
  const browser = findBrowser();
  if (!browser) throw new Error('no headless Chrome');
  const view = harnessViews().find((v) => v.id === 'settings')!;
  let html = harnessPage(view, 'dark');
  html = html.replace('<script nonce="harness">window.acquireVsCodeApi', '<script nonce="harness">window.__stub=1;window.acquireVsCodeApi');
  html = html.replace(/window\.acquireVsCodeApi = \(\) => \{ let s; return \{ postMessage\(\) \{\}/, 'window.acquireVsCodeApi = () => { let s; return { postMessage(m) { window.__posted.push(m); }');
  html = html.replace('</body>', `<script nonce="harness">${DRIVER}</script></body>`);
  html = html.replace('<body', '<body data-smoke="1"');
  const file = path.join(OUT, 'html', 'settings-smoke.html');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The stub must exist before the page script runs: define the queue first.
  fs.writeFileSync(file, html.replace('<script nonce="harness">window.__stub=1;', '<script nonce="harness">window.__posted=[];'));
  const r = spawnSync(browser, ['--no-sandbox', '--hide-scrollbars', `--user-data-dir=${PROFILE}`, '--window-size=1100,900', '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(file).toString()], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const m = /<title>R(\{[\s\S]*?\})<\/title>/.exec(r.stdout ?? '');
  assert.ok(m, 'the page did not report');
  const result = JSON.parse(m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')) as { posted: { type: string; op?: string; key?: string; raw?: unknown }[]; moreOpen: boolean; visible: number };
  const edits = result.posted.filter((p) => p.type === 'edit');
  const find = (key: string) => edits.find((e) => e.key === key);
  assert.deepEqual(find('jobs.dev.allowPushAndPrWithoutAsking'), { type: 'edit', op: 'set', key: 'jobs.dev.allowPushAndPrWithoutAsking', raw: true });
  assert.equal(find('jobs.github.mergeMethod')?.raw, 'squash');
  assert.equal(find('jobs.agentPollIntervalSeconds')?.raw, '91');
  assert.equal(find('jobs.notify.types.merged')?.raw, false, 'a chip that is on is turned off by a click');
  assert.equal(find('jobs.models.plan')?.raw, 'opus-5.5');
  assert.deepEqual(edits.filter((e) => e.key === 'jobs.autonomous.skip.validation').map((e) => e.raw), [false], 'Turn all off switches the one that is on, off');
  assert.equal(find('jobs.jira.projectKey')?.raw, 'XYZ');
  assert.equal(result.moreOpen, true);
  console.log(`settings page smoke: ${edits.length} edits posted, ${result.visible} rows visible after filtering "merge"`);
}

main();
