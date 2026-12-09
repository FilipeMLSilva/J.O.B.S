// The person's Dev/PO toggle is not held by a pending decision, run with the REAL parts: the real sidecar
// (`mode_rpc.rs`, the `jobs-decision` pending store file) and the real ModeEngine. Only VS Code is absent.
//   jobs-entry.mjs --config <file> mode-run
// The answers a scenario asserts on are printed to stdout once, at the end, as `[mode-run] key=value` lines.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SidecarManager } from '../../extension/src/sidecarManager.js';
import { StubModelProvider } from '../../extension/src/modelProvider.js';
import { ModeEngine } from '../../extension/src/mode/engine.js';
import type { ExecMode } from '../../extension/src/wizard/types.js';

const err = (m: string) => process.stderr.write(`${m}\n`);

export async function runMode(argv: string[]): Promise<number> {
  const ci = argv.indexOf('--config');
  const cfg = ci >= 0 ? (JSON.parse(fs.readFileSync(argv[ci + 1]!, 'utf8')) as Record<string, unknown>) : {};
  const bundled = String(cfg['jobs.headless.sidecar'] ?? '');
  if (!bundled || !fs.existsSync(bundled)) throw new Error(`the sandbox sidecar ${bundled} does not exist`);
  const storage = path.join(os.homedir(), 'mode-storage');
  fs.mkdirSync(storage, { recursive: true });
  const lines: string[] = [];
  const out = (k: string, v: unknown) => lines.push(`[mode-run] ${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);

  const manager = new SidecarManager({
    resolveCommand: () => ({ command: bundled, args: ['serve'], cwd: path.dirname(bundled) }),
    modelProvider: new StubModelProvider(),
    backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
    log: (m) => err(`[sidecar] ${m}`),
  });
  const sidecar = { request: <T>(method: string, params: unknown) => manager.request<T>(method, params) };
  try {
    await manager.start();
    await sidecar.request('mode/init', { storagePath: storage });
    let stored: ExecMode | undefined;
    const engine = new ModeEngine(sidecar, { get: () => stored, set: (m) => void (stored = m) });
    await engine.init();
    out('start', engine.mode);

    // A Dev plan gate is pending (the pending store's own file, as the pipeline leaves it).
    fs.writeFileSync(
      path.join(storage, 'decision-pending.json'),
      JSON.stringify([{ id: 'd1', ticket_id: 'ABC-101', kind: 'decision', payload: { question: 'which plan?' }, raised_at: 0 }]),
    );
    const auto = await engine.setMode('po'); // an automatic window (PO hand-off, backlog refine)
    out('auto_while_pending', `${auto.ok}:${auto.reason ?? ''}`);
    const person = await engine.setMode('po', { byPerson: true }); // the person's own click
    out('person_while_pending', `${person.ok}:${person.mode}`);
    out('mode_file', fs.readFileSync(path.join(storage, 'mode.json'), 'utf8').replace(/\s+/g, ''));
    const back = await engine.setMode('dev', { byPerson: true });
    out('person_back_to_dev', `${back.ok}:${back.mode}`);

    // A running task still refuses the person.
    await sidecar.request('mode/taskStarted', {});
    const busy = await engine.setMode('po', { byPerson: true });
    out('person_while_running', `${busy.ok}:${busy.reason ?? ''}`);
    await sidecar.request('mode/taskFinished', {});
    const after = await engine.setMode('po', { byPerson: true });
    out('person_after_task', `${after.ok}:${after.mode}`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } finally {
    manager.dispose();
  }
}
