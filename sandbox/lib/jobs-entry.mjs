// The sandbox's entry to the REAL headless CLI (headless/src/cli.ts, run through tsx). It exists only because
// `node headless/bin/jobs.mjs` run from the source tree throws "J.O.B.S version unavailable" (extension/src/version.ts
// has no __dirname under an ESM loader): this file does what headless/test-support/dry-jobs.mjs does, hands the
// version over, and then runs cli.ts unchanged. Nothing is faked: same host, same sidecar, same ports.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
globalThis.__JOBS_VERSION__ = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'package.json'), 'utf8')).version;
const tsx = createRequire(path.join(ROOT, 'headless', 'package.json')).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs');
const { register } = await import(pathToFileURL(tsx).href);
register();
if (process.argv.slice(2).includes('inbox-poll')) {
  // N01 to N04: the real live inbox (extension/src/inbox), polled headlessly. See inboxRun.ts.
  const { runInboxPolls } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'inboxRun.ts')).href);
  process.exitCode = await runInboxPolls(process.argv.slice(2));
} else if (process.argv.slice(2).includes('live-run')) {
  // X01 to X03: Expose goes live, with the real sidecar, manager, live engine and a real release build. See liveRun.ts.
  const { runLive } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'liveRun.ts')).href);
  process.exitCode = await runLive(process.argv.slice(2));
} else if (process.argv.slice(2).includes('roster-run')) {
  // K02: the agent roster, the blanket and the Hardline move, with the real sidecar and the real roster/expose engines. See rosterRun.ts.
  const { runRoster } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'rosterRun.ts')).href);
  process.exitCode = await runRoster(process.argv.slice(2));
} else if (process.argv.slice(2).includes('mode-run')) {
  // The person's Dev/PO toggle past a pending decision, with the real sidecar and ModeEngine. See modeRun.ts.
  const { runMode } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'modeRun.ts')).href);
  process.exitCode = await runMode(process.argv.slice(2));
} else if (process.argv.slice(2).includes('lifecycle-run')) {
  // Jira lifecycle orders and the draft PR's ready step, with the real Jira client and TicketLifecycle. See lifecycleRun.ts.
  const { runLifecycle } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'lifecycleRun.ts')).href);
  process.exitCode = await runLifecycle(process.argv.slice(2));
} else if (process.argv.slice(2).includes('field222-run')) {
  // The ticket card's "Mark all N ready", the In Review order of a ticket's pull requests as a whole, Revert & Let Go. See field222Run.ts.
  const { runField222 } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'field222Run.ts')).href);
  process.exitCode = await runField222(process.argv.slice(2));
} else if (process.argv.slice(2).includes('refine-tag-run')) {
  // Dev mode's "Needs refinement" follows the Refine by Devs tag; the checker's findings stay advice. See refineTagRun.ts.
  const { runRefineTag } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'refineTagRun.ts')).href);
  process.exitCode = await runRefineTag(process.argv.slice(2));
} else if (process.argv.slice(2).includes('master-run')) {
  // J01 to J07: the master @jobs chat, the credit budget, compaction that learns and handoff chats, with the real sidecar, routing and chat entry. See masterRun.ts.
  const { runMaster } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'masterRun.ts')).href);
  process.exitCode = await runMaster(process.argv.slice(2));
} else if (process.argv.slice(2).includes('toast-storm')) {
  // H03: the real toast service fed a storm of events beside a running pipeline. See toastStorm.ts.
  const { runToastStorm } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'toastStorm.ts')).href);
  process.exitCode = await runToastStorm(process.argv.slice(2));
} else if (process.argv.slice(2).includes('answer-pending')) {
  // H16: a person answering the waiting decision while another command is queued behind it. See answerPending.mjs.
  const { runAnswerPending } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'answerPending.mjs')).href);
  const { main } = await import(pathToFileURL(path.join(ROOT, 'headless', 'src', 'cli.ts')).href);
  process.exitCode = await runAnswerPending(process.argv.slice(2), main);
} else if (process.argv.slice(2).includes('second-run')) {
  // K01: a second run of the same ticket from another process, started once the first holds the ticket lock. See secondRun.mjs.
  const { runSecond } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'secondRun.mjs')).href);
  const { main } = await import(pathToFileURL(path.join(ROOT, 'headless', 'src', 'cli.ts')).href);
  process.exitCode = await runSecond(process.argv.slice(2), main);
} else if (process.argv.slice(2).includes('seed-sibling')) {
  // S18: a second checkout next to the scenario's repo. See seedSibling.mjs.
  const { seedSibling } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'seedSibling.mjs')).href);
  process.exitCode = seedSibling(process.argv.slice(2));
} else if (process.argv.slice(2).includes('merge-run')) {
  // C2: the cockpit's Merge button and Move to Done (MergeControl over the real Gh wrapper, allow-list and Jira client). See mergeRun.ts.
  const { runMerge } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'mergeRun.ts')).href);
  process.exitCode = await runMerge(process.argv.slice(2));
} else if (process.argv.slice(2).includes('story-run')) {
  // U01: the acceptance chain (field, description, none) through the real service and Jira client. See storyRun.ts.
  const { runStory } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'storyRun.ts')).href);
  process.exitCode = await runStory(process.argv.slice(2));
} else if (process.argv.slice(2).includes('detect-context')) {
  // S23: the real context-path detection (extension/src/wizard/atlassianProbe.ts), through the connector. See detectRun.ts.
  const { runDetectContext } = await import(pathToFileURL(path.join(ROOT, 'sandbox', 'lib', 'detectRun.ts')).href);
  process.exitCode = await runDetectContext(process.argv.slice(2));
} else {
  const { main } = await import(pathToFileURL(path.join(ROOT, 'headless', 'src', 'cli.ts')).href);
  process.exitCode = await main(process.argv.slice(2));
}
