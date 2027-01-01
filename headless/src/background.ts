// The J.O.B.S process that carries the flows while VS Code is closed (`flows/background.ts` holds the loop and the reasons). VS Code starts it
// as plain Node, with the folder of its storage as the only argument; everything else is read from the file the switch wrote. It has no window, asks nothing
// (a question waits in the run until the person is back), uses no model, and ends when the switch goes off.

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ActionDef } from '../../extension/src/automations/actions.js';
import { JobsExecutor, JobsGuard } from '../../extension/src/automations/adapters.js';
import { InboxEventWatcher } from '../../extension/src/automations/events.js';
import { FileStore } from '../../extension/src/automations/fileStore.js';
import { FileOutput } from '../../extension/src/automations/outputs.js';
import { LEASE_HEARTBEAT_MS } from '../../extension/src/devagent/pipeline/runLease.js';
import { actOf, NOT_YET } from '../../extension/src/flows/act.js';
import { backgroundLoop, eventsOf, holdWithoutEditor, readConfig, type BackgroundConfig, type Work } from '../../extension/src/flows/background.js';
import { eventKey, FlowRunner } from '../../extension/src/flows/runner.js';
import { thereOf, writeOf, type WritePorts } from '../../extension/src/flows/writes.js';
import { RunStore } from '../../extension/src/flows/runs.js';
import { systemNotice } from '../../extension/src/flows/signin.js';
import { FlowShelf } from '../../extension/src/flows/shelf.js';
import { stepDef } from '../../extension/src/flows/steps.js';
import type { StepDef } from '../../extension/src/flows/types.js';
import { SidecarLock, sidecarSocketPath } from '../../extension/src/lock.js';
import type { LmToolDeps } from '../../extension/src/lmtools/core.js';
import { keychainMirror, type MirrorRunner } from '../../extension/src/secrets/keychainMirror.js';
import { ticketKeyOfPr } from '../../extension/src/viewers/prActions.js';
import { loadConfig } from './config.js';
import { HeadlessHost, type HostOverrides } from './host.js';

const LOG_MAX = 200_000;
const NO_MODEL = 'This needs a model: it goes on when VS Code is open.';

/** Runs a helper with the value on its stdin, never on its command line. */
const nodeRunner: MirrorRunner = {
  run: (file, args, input) =>
    new Promise((resolve) => {
      const child = spawn(file, [...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      let out = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c: string) => (out += c));
      child.on('error', () => (clearTimeout(timer), resolve({ code: 127, stdout: '' })));
      child.on('close', (code) => (clearTimeout(timer), resolve({ code: code ?? 1, stdout: out })));
      child.stdin.on('error', () => undefined); // a helper that is not there closes it first
      child.stdin.end(input ?? '');
    }),
};

export interface BackgroundParts {
  config?: Partial<Pick<BackgroundConfig, 'helper' | 'hide' | 'secrets'>>;
  host?: HostOverrides;
  now?: () => number;
  /** One line for the person while no window is open. */
  tell(text: string): void;
  log(line: string): void;
}

/** What one stretch without VS Code works with: the same functions a window uses, over the same files. */
export async function openWork(storage: string, config: string, p: BackgroundParts): Promise<Work> {
  const now = p.now ?? (() => Date.now());
  const lockPath = path.join(storage, 'sidecar.lock.json');
  const c = loadConfig({ file: config });
  const mirror = p.config?.secrets === false ? undefined : keychainMirror(process.platform, nodeRunner, p.config?.helper);
  const host = await HeadlessHost.start(
    { ...c, storagePath: storage },
    {
      share: { lock: new SidecarLock(lockPath), socketPath: sidecarSocketPath(lockPath) },
      ...(mirror ? { secrets: { get: (key: string) => mirror.get(key) } } : {}),
      ...(p.config?.hide ? { filters: () => p.config!.hide! } : {}),
      // nobody is here to answer, so the answer is no
      approvals: { confirm: async () => false },
      reporter: { note: (l) => p.log(l) },
      ...p.host,
    },
  );
  const store = new FileStore(storage);
  const lm: LmToolDeps = {
    sidecar: host.sidecar,
    degraded: () => undefined,
    storagePath: storage,
    workspaceRoot: () => c.workspaceRoot,
    budget: () => c.budget,
    maxContextChars: () => c.contextMaxChars,
    reviewDraft: async () => Promise.reject(new Error(NO_MODEL)),
    inboxRefresh: () => host.inbox.refresh({ interactive: false }),
    trace: (l) => p.log(l),
  };
  const guard = new JobsGuard({ sidecar: host.sidecar, storagePath: storage, degraded: () => undefined, budget: () => c.budget });
  const say = { info: p.tell, warn: p.tell, error: p.tell };
  const shelf = new FlowShelf(storage, now, NOT_YET);
  const writes: WritePorts = {
    jira: () => host.kit.jira,
    postReview: async () => ({ posted: false, message: 'A review is posted when VS Code is open.' }), // held before it gets here
    reviewsOn: async () => Promise.reject(new Error('not read here')),
    madeMine: async (ticket) => {
      for (const f of await shelf.all()) await store.claim(eventKey('on.ticket-assigned', f.id, ticket));
    },
  };
  const act = actOf({
    reads: new JobsExecutor({ lm, sidecar: host.sidecar, now, runCommand: async () => undefined }),
    tell: new FileOutput(store.dataDir, now, say),
    review: lm.reviewDraft,
    ticketOf: async (pr) => {
      const row = (host.inbox.snapshot ?? (await lm.inboxRefresh())).result?.groups.flatMap((g) => g.prs).find((x) => `${x.repo}#${x.number}` === pr);
      return row && ticketKeyOfPr(row.title, '');
    },
    start: async () => ({ ok: false, why: 'a development starts when VS Code is open' }), // held before it gets here
    write: writeOf(writes),
    checkTicket: async () => Promise.reject(new Error(NO_MODEL)),
  });
  const runner = new FlowRunner({
    catalogue: stepDef,
    shelf,
    runs: new RunStore(storage, `bg-${process.pid}-${now().toString(36)}`, now),
    claim: (key) => store.claim(key),
    act,
    there: thereOf(writes),
    hold: async (def: StepDef) => holdWithoutEditor(def) ?? (await guard.killSwitch()) ?? (def.spends ? await guard.budget({ costsModelCall: true } as ActionDef) : undefined),
    now,
    beat: (fn) => {
      const t = setInterval(fn, LEASE_HEARTBEAT_MS);
      return () => clearInterval(t);
    },
    notice: (text) => p.tell(`J.O.B.S: ${text}`),
    log: (l) => p.log(l),
  });
  const watcher = new InboxEventWatcher();
  return {
    runner,
    news: async () => {
      const s = await host.inbox.refresh({ interactive: false });
      return eventsOf(s, watcher.observe(s));
    },
    close: async () => {
      await host.flushReports();
      host.dispose();
    },
  };
}

/** The log of this process, one small file that starts again when it grows. */
export function logTo(file: string): (line: string) => void {
  let last: Promise<unknown> = Promise.resolve();
  return (line) => {
    last = last.then(async () => {
      const size = await fs.stat(file).then((s) => s.size, () => 0);
      if (size > LOG_MAX) await fs.rename(file, `${file}.1`).catch(() => undefined);
      await fs.appendFile(file, `${new Date().toISOString()} ${line.replace(/\s+/g, ' ').slice(0, 500)}\n`, 'utf8').catch(() => undefined);
    });
  };
}

export async function background(storage: string, script: string): Promise<string> {
  const dir = path.join(storage, 'flows');
  await fs.mkdir(dir, { recursive: true });
  const log = logTo(path.join(dir, 'background.log'));
  const why = await backgroundLoop({
    storage,
    script,
    open: async () => {
      const c = await readConfig(storage);
      const file = path.join(dir, 'background.settings.json');
      await fs.writeFile(file, JSON.stringify(c?.settings ?? {}), 'utf8');
      log('VS Code is closed: the flows go on here');
      const tell = (text: string): void => {
        log(`told: ${text}`);
        void systemNotice({ platform: process.platform, ...(c?.helper ? { helper: c.helper } : {}), run: nodeRunner.run }, text).then((shown) => shown || log('the system did not show it'));
      };
      const w = await openWork(storage, file, { ...(c ? { config: c } : {}), log, tell });
      return { ...w, close: async () => (log('standing back'), w.close()) };
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
  });
  log(`ended: ${why}`);
  return why;
}

/* c8 ignore start: the process itself; a test starts it for real */
if (require.main === module) {
  const storage = process.argv[2];
  if (!storage || !path.isAbsolute(storage)) process.exit(2);
  background(storage, __filename).then(
    () => setTimeout(() => process.exit(0), 200),
    () => process.exit(1),
  );
}
/* c8 ignore stop */
