// An invented ServiceNow for the real-window E2E (the portfolio part `v240`) and for a person trying the ITSM cockpit by hand in the lab.
// It is the unit tests' in-memory FakeSnow (src/servicenow/fakeSnow.ts + src/itsm/testKit.ts rows) put behind a loopback HTTP server, so the
// extension's REAL client talks to it (client-credentials sign-in, the Table API, the form metadata). No real ServiceNow, no company data.
// The TypeScript is bundled on the fly with esbuild (a dev dependency of the extension) into the run's temp folder.
//
// By hand:  node scripts/e2e/itsm-world.mjs --serve [--port 8765]
//   then in a VS Code window set  jobs.servicenow.url = http://127.0.0.1:<port>, jobs.servicenow.clientId = client-1
//   and start it with  JOBS_SERVICENOW_CLIENT_SECRET=secret-1 JOBS_SERVICENOW_USER=alice  in the environment.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(here, '..', '..');

export const ITSM_CLIENT_ID = 'client-1';
export const ITSM_CLIENT_SECRET = 'secret-1';
export const ITSM_USER = 'alice';

/** The rows the part looks at (the unit tests' fixtures, see src/itsm/testKit.ts): INC0000001 is mine at 82% of its SLA (red), INC0000002 sits in my group with nobody on it (12%), RITM0000003 I only watch (Bob has it), CHG0000004 I opened, INC0000005 is nothing to do with me, INC0000006 is closed. */
export const ITSM_NUMBERS = { red: 'INC0000001', unassigned: 'INC0000002', byOther: 'RITM0000003', opened: 'CHG0000004', other: 'INC0000005', closed: 'INC0000006', toTriage: 'INC0000007' };

async function loadFake() {
  const { build } = await import(pathToFileURL(path.join(extRoot, 'node_modules', 'esbuild', 'lib', 'main.js')).href).then((m) => m.default ?? m);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-itsm-world-'));
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(entry, `export { FakeSnow } from ${JSON.stringify(path.join(extRoot, 'src', 'servicenow', 'fakeSnow.ts').replace(/\\/g, '/'))};\nexport { itsmTables, taskRow, ME, MY_GROUP, sid } from ${JSON.stringify(path.join(extRoot, 'src', 'itsm', 'testKit.ts').replace(/\\/g, '/'))};\n`);
  const out = path.join(dir, 'world.mjs');
  await build({ entryPoints: [entry], outfile: out, bundle: true, platform: 'node', format: 'esm', target: 'node18', external: ['vscode'], define: { __JOBS_VERSION__: JSON.stringify('0.0.0-e2e') }, logLevel: 'silent' });
  const mod = await import(pathToFileURL(out).href);
  return { mod, dir };
}

/** Starts the fake instance on a loopback port. `tables` (optional) are merged over the default rows. */
export async function startItsmWorld({ port = 0, log = () => {}, tables = {} } = {}) {
  const { mod, dir } = await loadFake();
  // The origin the fake insists on is the one the extension is given, so it is fixed once the port is known.
  let fake;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      try {
        const r = await fake.send({ method: req.method, url: `${fake.origin}${req.url}`, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])), ...(raw ? { body: raw } : {}) });
        res.writeHead(r.status, r.headers);
        res.end(r.text);
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(e?.message ?? e) } }));
      }
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const base = mod.itsmTables();
  // INC0000007: mine, in progress, nobody has triaged it: the one that offers Triage.
  base.task.push(mod.taskRow({ id: mod.sid(7), number: ITSM_NUMBERS.toTriage, cls: 'incident', clsLabel: 'Incident', desc: 'mine, to triage', state: ['2', 'In Progress'], assignee: [mod.ME, 'Alice Example'], group: [mod.MY_GROUP, 'Payments'] }));
  fake = new mod.FakeSnow({ origin: url, clientId: ITSM_CLIENT_ID, clientSecret: ITSM_CLIENT_SECRET, tables: { ...base, ...tables } });
  log(`[itsm-world] fake ServiceNow at ${url}`);
  return {
    url,
    fake,
    /** Every request the extension sent that was not a read (a write must never happen without a click). */
    writes: () => fake.writes(),
    requests: () => fake.requests,
    close: async () => {
      await new Promise((r) => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--serve')) {
  const i = process.argv.indexOf('--port');
  const world = await startItsmWorld({ port: i > 0 ? Number(process.argv[i + 1]) : 0, log: console.log });
  console.log(`Set jobs.servicenow.url=${world.url}  jobs.servicenow.clientId=${ITSM_CLIENT_ID}; start VS Code with JOBS_SERVICENOW_CLIENT_SECRET=${ITSM_CLIENT_SECRET} JOBS_SERVICENOW_USER=${ITSM_USER}. Ctrl+C stops it.`);
  process.on('SIGINT', async () => {
    await world.close();
    process.exit(0);
  });
}
