// In the real window. One feature, K01:
//   seed 3 custom agents (+ a skill, an MCP config, a hook, an instructions file and state) in the throwaway ~/.copilot;
//   open the Agents view (Adaptive Mechanism) and approve the blanket; integrate 2 agents in the per-repo dropdown;
//   check the settings VS Code accepted suppress the rest (nothing moved), the integrated two stay visible through the mirror,
//   and Turn off restores every setting exactly;
//   Expose (Hardline): the 2 integrated agents are in J.O.B.S's agent folder, the 1 not integrated is in the backup, the alien
//   mechanism is in the backup with a manifest, state stays; Diff my source edits lists exactly the 2 as new, sanitised files;
//   the restore puts the setup back byte for byte.
// Run it alone: node scripts/e2e-vscode.mjs --overlay-dist --only K01
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { pressCard } from './cards.mjs';

const KEYS = ['chat.agentFilesLocations', 'chat.agentSkillsLocations', 'chat.instructionsFilesLocations', 'chat.hookFilesLocations'];
const EMAIL = 'dev.person@corp.example.test';

function walk(dir, base = dir, out = {}) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const rel = path.relative(base, p).replace(/\\/g, '/');
    if (fs.statSync(p).isDirectory()) {
      out[rel] = null;
      walk(p, base, out);
    } else {
      // A file another process holds open (EBUSY/EPERM on Windows: a log the window writes) cannot be read: it is listed with a fixed marker, so its presence is still compared; every readable file is compared byte for byte.
      try {
        out[rel] = fs.readFileSync(p, 'utf8');
      } catch (e) {
        if (!/EBUSY|EPERM|EACCES/.test(String(e?.code))) throw e;
        out[rel] = '<locked>';
      }
    }
  }
  return out;
}

function parseJsonc(text) {
  const noComments = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str ?? '').replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(noComments);
}

function write(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

/** The throwaway ~/.copilot the feature starts from: 3 custom agents, a skill, an MCP config, a hook, an instructions file and state. Written BEFORE the window starts (the blanket is asked at start). */
export function seedCopilot(copilot) {
  write(copilot, 'agents/alpha.agent.md', `---\nname: alpha\ndescription: Works in the API\n---\nAsk ${EMAIL} before deploying.\n`);
  write(copilot, 'agents/beta.agent.md', '---\nname: beta\ndescription: Works in the web app\n---\nBeta rules.\n');
  write(copilot, 'agents/gamma.agent.md', '---\nname: gamma\ndescription: Not integrated\n---\nGamma rules.\n');
  write(copilot, 'skills/pdf/SKILL.md', 'a skill of mine\n');
  write(copilot, 'mcp-config.json', '{"mcpServers":{"notes":{"command":"node"}}}\n');
  write(copilot, 'hooks/other.json', '{"hooks":[]}\n');
  write(copilot, 'copilot-instructions.md', 'my own rules\n');
  write(copilot, 'config.json', '{"firstLaunchAt":"2026-01-01T00:00:00Z"}\n');
  write(copilot, 'session-state/s1/events.jsonl', '{"e":1}\n');
  write(copilot, 'memory/m.md', 'my memory\n');
}

// Expose goes live by default and builds the source with cargo for minutes: not what this feature is about. Long lines of the details document must not wrap (a regex reads one line).
export const K_SETTINGS = { 'jobs.expose.live': false, 'editor.wordWrap': 'off', '[markdown]': { 'editor.wordWrap': 'off' } };

/** J.O.B.S's own question (one way to ask): an ask card in the cockpit when it shows, else a native modal. Whichever is up and matches `re`. */
async function askAny(rig, re, ms = 40000) {
  const cardExpr = String.raw`(() => { const c = document.querySelector('.askcard[data-ask]'); return c ? { text: c.innerText.replace(/\s+/g, ' '), buttons: [...c.querySelectorAll('[data-act=ask]')].map((b) => b.textContent.trim()) } : null; })()`;
  return waitFor(async () => {
    const d = await rig.dialogState().catch(() => null);
    if (d && re.test(`${d.message} ${d.detail}`)) return { kind: 'native', text: `${d.message} ${d.detail}`, buttons: d.buttons };
    for (const [sid, t] of rig.sessions) {
      if (t.type !== 'iframe' || !/vscode-webview/.test(t.url)) continue;
      try {
        const c = await rig.eval(sid, cardExpr);
        if (c && re.test(c.text) && (await rig.frameBox(sid))) return { kind: 'card', sid, ...c };
      } catch {
        // a webview that is gone
      }
    }
    return null;
  }, `a question matching ${re}`, ms, 300);
}

async function askClick(rig, a, labelRe) {
  if (a.kind === 'native') return rig.clickDialog(labelRe);
  const ok = await rig.eval(a.sid, `(() => { const b = [...document.querySelectorAll('.askcard [data-act=ask]')].find((x) => ${labelRe}.test(x.textContent.trim())); if (b) b.click(); return !!b; })()`);
  if (!ok) throw new Error(`the card has no button matching ${labelRe}: ${a.buttons.join(' / ')}`);
  return 'card';
}

/** The text of the active editor, read across its pages (Monaco draws only the visible lines): the lines in order, each once. */
async function editorText(rig) {
  const seen = [];
  for (let i = 0; i < 25; i++) {
    const lines = await rig.wbEval("[...document.querySelectorAll('.editor-instance .view-lines .view-line')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((l) => l.textContent.replace(/\u00a0/g, ' '))");
    const before = seen.length;
    for (const l of lines) if (l.trim() && !seen.includes(l)) seen.push(l);
    if (i > 0 && seen.length === before) break;
    await rig.press('PageDown', 'PageDown', 34);
    await sleep(300);
  }
  return seen.join('\n');
}

export async function runK(ctx) {
  const { rig, w, report } = ctx;
  const home = w.home;
  const copilot = path.join(home, '.copilot');
  const settingsFile = rig.settingsFile();
  const userSettings = () => parseJsonc(fs.readFileSync(settingsFile, 'utf8'));
  const blanketKeys = () => KEYS.filter((k) => k in userSettings());
  const storageDir = path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');
  const apiName = 'ghe.example.test/acme/widget-api';
  const webName = 'ghe.example.test/acme/widget-web';

  await report.feature('K01', 'Stage K: the Agents view, the blanket (Adaptive) and Expose as Hardline: integrate 2 of 3 agents, Turn off restores, Expose moves, Diff lists 2 new sanitised files, restore is exact', async (f) => {
    // J.O.B.S raises no VS Code notification by default (the bell and tray carry them: jobs.notify.vscodeNotifications is off); a feature that reads toasts turns them on.
    await rig.bridge('__setConfig', [], { section: '', key: 'jobs.notify.vscodeNotifications', value: true }).catch(() => undefined);
    await cleanLayout(rig, { keepSidebar: true });
    f.check(!fs.existsSync(path.join(copilot, 'jobs')) && !fs.existsSync(path.join(home, '.jobs')), 'before anything: no ~/.copilot/jobs and no ~/.jobs in the throwaway home (never the real one)');

    f.step('the throwaway ~/.copilot was seeded before the window started: 3 custom agents, a skill, an MCP config, a hook, an instructions file, and state');
    if (!fs.existsSync(path.join(copilot, 'agents', 'alpha.agent.md'))) seedCopilot(copilot);
    // The window writes files of its own into ~/.copilot (logs/, installed-plugins): what must stay put is every file the feature seeded, compared byte for byte, and nothing seeded may go missing.
    const probe = fs.mkdtempSync(path.join(w.root, 'seedkeys-'));
    seedCopilot(probe);
    const seedKeys = new Set(Object.keys(walk(probe)));
    fs.rmSync(probe, { recursive: true, force: true });
    const norm = (m) => Object.fromEntries(Object.entries(m).filter(([k]) => seedKeys.has(k)));
    const before = norm(walk(copilot));
    rig.writeSettings(K_SETTINGS);
    await sleep(1500);
    const settingsBefore = userSettings();

    f.step('the one approval for the blanket (asked once, at window start) names what it suppresses and what it cannot');
    rig.approverPaused = true;
    const ask = await askAny(rig, /blanket/i, 60000);
    f.check(/agents: alpha, beta, gamma/.test(ask.text) && /MCP servers you have: notes/.test(ask.text) && /skills: 1 found/.test(ask.text), 'the approval lists the agents by name and the skill, and names the MCP server as one it cannot suppress', ask.text.slice(0, 260));
    f.check(/can't be suppressed in Adaptive; Expose moves it/.test(ask.text), 'it says which kinds have no switch: "can\'t be suppressed in Adaptive; Expose moves it"');
    f.check(/exactly as it was/.test(ask.text) && /Nothing is moved or deleted/.test(ask.text), 'it promises Turn off restores exactly and that nothing is moved or deleted');
    await f.shot(rig, 'k-01-blanket-approval-dark.png', 'the blanket approval');
    f.check(ask.buttons.some((b) => /Put the blanket on/.test(b)) && ask.buttons.some((b) => /Cancel|Not now/i.test(b)), 'it offers Put the blanket on and a way to say no (Cancel / Not now)', ask.buttons.join(' / '));
    await askClick(rig, ask, /Put the blanket on/i);
    rig.approverPaused = false;
    await rig.runId('jobs.openAgents');

    // `jobs.openAgents` is the Agents screen (the old page, its per-repo dropdown and "Add New Definition…" are gone): a New agent button opens the Scaffold Agent chat.
    let sid = await rig.findWebview("document.querySelector('[data-new-agent]')", 40000);
    await sleep(800);
    let text = await rig.text(sid);
    f.check(/New agent/.test(text) && /Re-probe models/.test(text), 'the Agents screen has its New agent and Re-probe models buttons', text.slice(0, 80).replace(/\s+/g, ' '));
    const newAgents = await rig.eval(sid, "document.querySelectorAll('[data-slot-act=\"newAgent\"]').length");
    f.check(newAgents === 0, 'the step rows carry no New agent link (the head button opens the chat, checked above)', String(newAgents));
    f.check(['nextjs-backend', 'aws-iac', 'react-native-ios'].every((n) => !text.includes(n)), 'and none of the retired stack defaults (2.5.0 B3, files deleted 2026-11-20)');
    await f.shot(rig, 'k-02-agents-view-dark.png', 'the Agents view');

    f.step('the settings VS Code accepted: the user folders are switched off through its own switches, nothing was moved');
    await waitFor(() => blanketKeys().length >= 4, 'the blanket settings in settings.json', 30000, 500);
    const s1 = userSettings();
    f.check(s1['chat.agentFilesLocations']?.['~/.copilot/agents'] === false && s1['chat.agentFilesLocations']?.['~/.jobs/agents'] === true, 'chat.agentFilesLocations turns ~/.copilot/agents off and the J.O.B.S mirror folder on', JSON.stringify(s1['chat.agentFilesLocations']));
    f.check(s1['chat.agentSkillsLocations']?.['~/.copilot/skills'] === false, 'chat.agentSkillsLocations turns ~/.copilot/skills off');
    f.check(s1['chat.instructionsFilesLocations']?.['~/.copilot/instructions'] === false && s1['chat.hookFilesLocations']?.['~/.copilot/hooks'] === false, 'instruction files and hooks folders are off');
    f.check(!('chat.mcp.deniedServers' in s1), 'MCP servers are not touched: the real VS Code has no user-level switch (chat.mcp.deniedServers is "not a registered configuration", found by the first run of this feature)');
    f.check(JSON.stringify(norm(walk(copilot))) === JSON.stringify(before), 'nothing in ~/.copilot moved or changed: the suppression is only settings');
    const snap = JSON.parse(fs.readFileSync(path.join(home, '.jobs', 'blanket.json'), 'utf8'));
    f.check(Object.keys(snap.keys).length === 4, 'the snapshot of the 4 keys exactly as they were is saved in ~/.jobs/blanket.json', Object.keys(snap.keys).join(', '));

    f.step('integrate 2 agents through the dropdown: alpha for the API repo, beta for the web repo');
    // The per-repo dropdown is gone; a repo's own agent is a step override on the Agents screen: "Override a step..." (Development), then its Agent select.
    const choose = async (repo, agent) => {
      sid = await rig.findWebview("document.querySelector('select[data-slot-sel=add]')", 30000);
      await rig.eval(sid, `(() => { const s = document.querySelector('select[data-slot-sel=add][data-repo=${JSON.stringify(repo)}]'); if (!s) throw new Error('no Override a step select for ${repo}'); s.value = 'development'; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
      const sel = `select[data-slot-sel=set][data-repo=${JSON.stringify(repo)}][data-slot=development][data-field=agent]`;
      await waitFor(() => rig.eval(sid, `!!document.querySelector(${JSON.stringify(sel)})`), `the Development override row of ${repo}`, 20000, 300);
      await rig.eval(sid, `(() => { const s = document.querySelector(${JSON.stringify(sel)}); s.value = ${JSON.stringify(agent)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
      await waitFor(() => {
        try {
          return JSON.parse(fs.readFileSync(path.join(storageDir, 'roster-map.json'), 'utf8')).repos[repo]?.slots?.development?.agent === agent;
        } catch {
          return false;
        }
      }, `the map to hold ${repo} -> ${agent}`, 20000, 300);
      await sleep(1200);
    };
    await choose(apiName, 'alpha');
    await choose(webName, 'beta');
    const map = JSON.parse(fs.readFileSync(path.join(storageDir, 'roster-map.json'), 'utf8'));
    f.check(map.repos[apiName]?.slots?.development?.agent === 'alpha' && map.repos[webName]?.slots?.development?.agent === 'beta', 'the map (in J.O.B.S\'s VS Code storage, not ~/.copilot) holds alpha for the API repo and beta for the web repo as their Development step', JSON.stringify(Object.fromEntries(Object.entries(map.repos).map(([k, v]) => [k.split('/').pop(), v.slots?.development?.agent]))));
    f.check(!fs.existsSync(path.join(copilot, 'jobs')), 'still no ~/.copilot/jobs folder: the map lives in the VS Code storage');
    await waitFor(() => fs.existsSync(path.join(home, '.jobs', 'agents', 'beta.agent.md')), 'the mirror of beta', 20000, 300);
    const mirror = fs.readdirSync(path.join(home, '.jobs', 'agents')).sort();
    f.check(mirror.includes('alpha.agent.md') && mirror.includes('beta.agent.md') && !mirror.includes('gamma.agent.md'), 'the mirror holds exactly the 2 integrated agents (gamma, not integrated, stays suppressed)', mirror.join(', '));
    f.check(JSON.stringify(norm(walk(copilot))) === JSON.stringify(before), 'the originals are untouched');
    sid = await rig.findWebview("document.querySelector('select[data-slot-sel=set][data-field=agent][data-repo]')", 30000);
    text = await rig.text(sid);
    const picked = await rig.eval(sid, `[...document.querySelectorAll('select[data-slot-sel=set][data-slot=development][data-field=agent][data-repo]')].map((s) => s.value).sort().join(',')`);
    f.check(picked === 'alpha,beta', 'the Agents screen shows alpha and beta as the Development agents of the two repos', picked);
    await f.shot(rig, 'k-03-agents-integrated-dark.png', 'two agents integrated');

    f.step('J.O.B.S: Turn off restores every setting exactly; Turn on puts the blanket back');
    const t0 = Date.now();
    await rig.installObservers().catch(() => undefined); // idempotent; a workbench reload after the chat.* settings changes would have dropped window.__e2e
    await rig.runId('jobs.turnOff');
    await waitFor(() => blanketKeys().length === 0, 'the blanket settings to be removed', 30000, 500);
    f.check(JSON.stringify(userSettings()) === JSON.stringify(settingsBefore), 'settings.json is exactly what it was before the blanket', JSON.stringify(userSettings()).slice(0, 160));
    f.check(!fs.existsSync(path.join(home, '.jobs')), 'the mirror and the snapshot are gone');
    f.check(JSON.stringify(norm(walk(copilot))) === JSON.stringify(before), '~/.copilot is untouched');
    const toasts = (await rig.seen('toasts', t0)).map((t) => t.msg).join(' | ');
    const obs = /back exactly as it was/.test(toasts) ? '' : ` [diagnostic: __e2e ${await rig.wbEval('typeof window.__e2e').catch(() => '?')}; toasts now ${JSON.stringify(await rig.toastsNow().catch(() => []))}]`;
    f.check(/back exactly as it was/.test(toasts), 'it says so', toasts.slice(0, 160) + obs);
    report.cmd('jobs.turnOff', 'PASS', 'palette command, after the blanket was on', 'every setting back exactly; the mirror and snapshot removed');
    await rig.runId('jobs.turnOn');
    await waitFor(() => blanketKeys().length >= 4, 'the blanket to come back', 30000, 500);
    f.check(fs.existsSync(path.join(home, '.jobs', 'agents', 'alpha.agent.md')), 'Turn on puts the blanket and the mirror back');
    report.cmd('jobs.turnOn', 'PASS', 'palette command', 'the blanket and the mirror came back');

    const T = (m) => console.log(`[k01 ${new Date().toISOString()}] ${m}`);
    T('expose press');
    f.step('Expose Mechanism: the question says what matters; "Read the full details" lists what moves, what is adopted and what stays');
    await cleanLayout(rig, { keepSidebar: true });
    rig.approverPaused = true;
    await pressCard(ctx, 'jobs.exposeMechanism', { settleMs: 2500, keepOpen: true });
    let q = await askAny(rig, /Expose Mechanism/i, 40000);
    f.check(/cannot be undone/i.test(q.text) && /item\(s\) of your ~\/\.copilot move to a backup \(2 adopted into J\.O\.B\.S/.test(q.text), 'the question says it cannot be undone and that the items of ~/.copilot move to a backup, 2 adopted', q.text.slice(0, 300));
    f.check(q.buttons.some((b) => /Read the full details/.test(b)) && q.buttons.some((b) => /I understand/.test(b)), 'its buttons include Read the full details and the exact confirming button', q.buttons.join(' / '));
    await askClick(rig, q, /Read the full details/i);
    await waitFor(async () => /Expose Mechanism/.test((await rig.tabs()).find((t) => t.active)?.label ?? '') || (await rig.tabs()).some((t) => /Untitled/.test(t.label)), 'the details document to open', 20000, 300).catch(() => undefined);
    await sleep(1200);
    await rig.bridge('workbench.action.focusActiveEditorGroup').catch(() => {});
    const d = await editorText(rig);
    f.ev(`details document read: ${d.split(String.fromCharCode(10)).length} lines, ${d.length} characters`);
    f.check(/ADAPTIVE MECHANISM INTO THE HARDLINE MECHANISM/.test(d), 'the details say Expose turns the Adaptive Mechanism into the Hardline Mechanism');
    f.check(/MOVES to .*pre-expose.*: \d+ item/.test(d) && /agents\/gamma\.agent\.md/.test(d) && /skills\/pdf/.test(d) && /mcp-config\.json/.test(d), 'they list what moves: gamma, the skill, the MCP config', d.match(/MOVES[^\n]*/)?.[0].slice(0, 220));
    f.check(/ADOPTED .*: 2/.test(d) && /agents\/alpha\.agent\.md/.test(d) && /agents\/beta\.agent\.md/.test(d), 'they list the 2 adopted agents', d.split(String.fromCharCode(10)).slice(-4).join(' | '));
    f.check(/NOT KNOWN to J\.O\.B\.S/.test(d), 'they have a separate block for items J.O.B.S does not know');
    f.check(/STAYS: your sign-in, sessions, history, memory/.test(d) && /config\.json/.test(d) && /session-state/.test(d), 'they list what stays: config.json, session-state, memory');
    await f.shot(rig, 'k-04-expose-hardline-warning-dark.png', 'the Hardline details');
    await rig.bridge('workbench.action.revertAndCloseActiveEditor').catch(() => {});
    q = await askAny(rig, /Expose Mechanism/i, 40000);
    await askClick(rig, q, /I understand/i);
    rig.approverPaused = false;
    T('expose confirmed');
    await waitFor(() => fs.existsSync(path.join(copilot, 'jobs', '.exposed')), 'the .exposed marker', 120000, 1000);
    const backups = path.join(home, '.copilot-backups');
    await waitFor(() => fs.existsSync(backups) && fs.readdirSync(backups).some((n) => fs.existsSync(path.join(backups, n, 'manifest.json'))), 'the pre-expose backup and its manifest', 60000, 500);
    await sleep(2500);

    f.step('after Expose: 2 agents in J.O.B.S\'s folder, 1 in the backup, the alien mechanism moved, state stays, the blanket is lifted');
    const adoptedDir = path.join(copilot, 'jobs', 'source', 'jobs-expose', 'agents');
    f.check(fs.existsSync(path.join(adoptedDir, 'alpha.agent.md')) && fs.existsSync(path.join(adoptedDir, 'beta.agent.md')), 'alpha and beta are in J.O.B.S\'s agent folder in the exposed tree', fs.existsSync(adoptedDir) ? fs.readdirSync(adoptedDir).join(', ') : 'no folder');
    f.check(!fs.existsSync(path.join(adoptedDir, 'gamma.agent.md')), 'gamma (not integrated) is not');
    const stamp = fs.readdirSync(backups).find((n) => /-pre-expose$/.test(n)) ?? '';
    const moved = path.join(backups, stamp, 'moved');
    f.check(/^\d{8}T\d{6}Z-pre-expose$/.test(stamp), 'the backup is ~/.copilot-backups/<UTC>-pre-expose', stamp);
    f.check(fs.existsSync(path.join(moved, 'agents', 'gamma.agent.md')) && !fs.existsSync(path.join(copilot, 'agents', 'gamma.agent.md')), 'gamma is in the backup and left ~/.copilot/agents');
    f.check(['skills/pdf/SKILL.md', 'mcp-config.json', 'hooks/other.json', 'copilot-instructions.md'].every((r) => fs.existsSync(path.join(moved, r)) && fs.readFileSync(path.join(moved, r), 'utf8') === before[r]), 'the skill, MCP config, hook and instructions file are in the backup, byte for byte');
    f.check(!['skills/pdf', 'mcp-config.json', 'hooks/other.json', 'copilot-instructions.md', 'agents/alpha.agent.md', 'agents/beta.agent.md'].some((r) => fs.existsSync(path.join(copilot, r))), 'none of them is in ~/.copilot any more (the mirrors of alpha and beta are named jobs-user-*)');
    f.check(['config.json', 'session-state/s1/events.jsonl', 'memory/m.md'].every((r) => fs.readFileSync(path.join(copilot, r), 'utf8') === before[r]), 'state stays: config.json, the session and the memory are untouched');
    f.check(blanketKeys().length === 0 && JSON.stringify(userSettings()['jobs.expose.live']) === 'false' && !fs.existsSync(path.join(home, '.jobs')), 'Hardline lifted the blanket: its settings are gone from settings.json');
    await cleanLayout(rig);
    await rig.runId('jobs.openMechanism');
    sid = await rig.findWebview("/Mechanism/i.test(document.body.innerText) && document.body.innerText.length > 400", 30000);
    const mech = await rig.text(sid);
    f.check(!/Hardline Mechanism/.test(mech), 'the name chip "Hardline Mechanism" is gone from the Mechanism page (decision; src/roster/surfaces.test.ts and mechanism.test.ts assert the same absence)');
    f.check(/Hardline: the agents you integrated were adopted/i.test(mech) && /Agent roster/i.test(mech) && /alpha[\s\S]{0,40}adopted from yours/i.test(mech) && /beta[\s\S]{0,40}adopted from yours/i.test(mech), 'the Mechanism view says Hardline in its roster note and lists the roster with alpha and beta as adopted from yours', mech.match(/Agent roster[\s\S]{0,260}/)?.[0].replace(/\s+/g, ' '));
    await f.shot(rig, 'k-05-mechanism-hardline-dark.png', 'the Mechanism view, Hardline');

    f.step('Diff my source edits: exactly the 2 adopted agents, as new files, sanitised');
    // The patch's What and why is written by the summary model (source.ts aiNote). The window has no Copilot: the fake provider answers only what is scripted, so an unscripted prompt was a
    // thrown error, a `copilot model-transient` recovery report and, on the CI runner, no message within the wait. The note is scripted like every other model answer in the suites.
    fs.mkdirSync(path.dirname(w.modelScript), { recursive: true });
    fs.appendFileSync(w.modelScript, JSON.stringify({ label: 'K01 patch note', match: 'You write the .What and why. note of an improvement patch', answer: 'E2E scripted note: two adopted user agents travel as new files.' }) + '\n');
    const patchCard = (ms) => rig.waitCard(/differs? from the shipped copy|identical to the shipped|could not write/i, ms).catch(() => undefined);
    T('diff press');
    const d0 = Date.now();
    // The first Diff after Expose reads a freshly written source tree (Windows scans it): the prompt comes up several seconds late. In the cockpit it is an inline field of an ask card, else an input box.
    const cardInput = rig.findWebview("document.querySelector('.askcard [data-ask-input]')", 25000).then((csid) => rig.eval(csid, "(() => { const i = document.querySelector('.askcard [data-ask-input]'); i.focus(); i.value = 'E2E: adopted agents only'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.askcard [data-act=ask][data-data=done]').click(); return true; })()")).catch(() => undefined);
    await pressCard(ctx, 'jobs.diffSourceEdits', { settleMs: 25000, keepOpen: true, onQuick: async (qi, r) => void (await r.answerInput('E2E: adopted agents only')) });
    await cardInput;
    T('diff pressCard returned');
    // A sidecar busy with the freshly written source tree can bring the prompt up after the settle time above: answer it whenever it comes (or see that the answer already went).
    await waitFor(async () => {
      const qi = await rig.quickInputState().catch(() => null);
      if (qi && /Improvement patch/i.test(`${qi.title} ${qi.placeholder}`)) {
        await rig.answerInput('E2E: adopted agents only');
        return true;
      }
      if ((await patchCard(1500)) || (await rig.seen('toasts', d0)).some((t) => /differs? from the shipped copy|identical to the shipped|could not write/.test(t.msg))) return true;
      return null;
    }, 'the patch prompt to be answered or the patch message', 90000, 500).catch(() => undefined);
    T('diff answered');
    // With the cockpit showing (keepOpen above), the message is not a toast: it is an in-page confirm card with one "Open package" button (pageAskVscode.ts). Read either.
    const msg = await waitFor(async () => (await rig.seen('toasts', d0)).map((t) => t.msg).find((m) => /differs? from the shipped copy|identical to the shipped|could not write/.test(m)) ?? (await patchCard(1500))?.text ?? null, 'the patch message', 60000, 500).catch(async () => (await f.shot(rig, 'k-06-diff-stuck-dark.png', 'Diff: no message'), `no message; toasts: ${(await rig.seen('toasts', d0)).map((t) => t.msg).join(' | ')}; console: ${rig.extLines(/expose|patch|jobs-/i, d0).join(' | ')}; dialog: ${JSON.stringify(await rig.dialogState().catch(() => null))}; quick: ${JSON.stringify(await rig.quickInputState().catch(() => null))}`));
    const leftCard = await patchCard(1000);
    if (leftCard) await rig.pressCard(leftCard, /./); // the single "Open package" button: closes the card before the restore step
    f.check(/2 source files differ from the shipped copy/.test(msg), 'it says exactly 2 source files differ', msg.replace(/\s+/g, ' ').slice(0, 200));
    f.check(/2 adopted user agents \(alpha\.agent\.md, beta\.agent\.md\) travel as new files, sanitised/.test(msg), 'and names them as adopted user agents', msg.replace(/\s+/g, ' ').slice(-220));
    const pkgDir = /The package is (.+?): the diff/.exec(msg)?.[1];
    f.check(!!pkgDir && fs.existsSync(pkgDir), 'the patch package folder exists', pkgDir);
    const patch = pkgDir ? fs.readFileSync(path.join(pkgDir, 'improvement.patch'), 'utf8') : '';
    f.check((patch.match(/^new file mode/gm) ?? []).length === 2 && /jobs-expose\/agents\/alpha\.agent\.md/.test(patch) && /jobs-expose\/agents\/beta\.agent\.md/.test(patch) && !/gamma/.test(patch), 'the patch holds exactly alpha and beta as new files');
    f.check(!patch.includes(EMAIL) && /<email-\d+>/.test(patch), 'the sanitiser ran over the agent file: the e-mail address is a placeholder', patch.match(/Ask .*/)?.[0]);
    f.check(!!pkgDir && /Adopted user agents/.test(fs.readFileSync(path.join(pkgDir, 'WHAT-AND-WHY.md'), 'utf8')), 'WHAT-AND-WHY.md lists them as adopted user agents');
    f.check(!!pkgDir && /E2E scripted note: two adopted user agents/.test(fs.readFileSync(path.join(pkgDir, 'WHAT-AND-WHY.md'), 'utf8')), 'and carries the note the summary model wrote (the scripted answer reached the package)');
    report.cmd('jobs.diffSourceEdits', 'PASS', 'Home card, after Expose adopted 2 agents (K01)', 'the 2 adopted agents are the only new files, sanitised');

    f.step('restore: Restore my previous .copilot setup puts everything back byte for byte');
    const mechState = await cleanLayout(rig, { keepSidebar: true });
    void mechState;
    const r0 = Date.now();
    rig.approverPaused = true;
    await rig.runId('jobs.restorePreviousCopilot');
    const rq = await askAny(rig, /Restore your previous \.copilot setup/i, 40000);
    await askClick(rig, rq, /Restore my previous/i);
    rig.approverPaused = false;
    await waitFor(() => fs.existsSync(path.join(copilot, 'agents', 'gamma.agent.md')), 'gamma to be back', 60000, 500);
    await sleep(2000);
    const after = norm(walk(copilot));
    const same = Object.entries(before).filter(([rel, t]) => after[rel] !== t).map(([rel]) => rel);
    f.check(same.length === 0, 'every file of the seeded setup is back, byte for byte', same.join(', '));
    f.check(!fs.existsSync(path.join(copilot, 'agents', 'jobs-user-alpha.agent.md')) && !fs.existsSync(path.join(adoptedDir, 'alpha.agent.md')), 'the mirrors and the adopted copies are gone');
    const t1 = (await rig.seen('toasts', r0)).map((t) => t.msg).join(' | ');
    f.check(/back exactly as it was/.test(t1), 'it says the previous setup is back exactly as it was', t1.slice(0, 160));
    report.cmd('jobs.restorePreviousCopilot', 'PASS', 'palette command, after Expose', 'the moved-aside setup came back byte for byte');
    report.cmd('jobs.openAgents', 'PASS', 'palette command', 'the Agents screen with its New agent buttons (2.5.1 M5a)');
  });
}
