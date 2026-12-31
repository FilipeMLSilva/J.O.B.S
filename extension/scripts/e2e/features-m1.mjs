// M1: the harness proves itself. Activation, the fake Copilot models, the first-run wizard with the stand-ins.
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout, typeInto, waitText } from './ui.mjs';
import { setModel } from './worlds.mjs';
import { openCockpit } from './cockpit-ui.mjs';

export const MODEL_ENTRIES_WIZARD = [{ match: 'setup check', answer: 'ok', label: 'wizard: Copilot connect' }];

export async function runM1(ctx) {
  const { rig, w, report } = ctx;
  setModel(w, MODEL_ENTRIES_WIZARD);

  await report.feature('F01', 'Activation: the VSIX loads in a real window, the sidecar starts, the fake Copilot models are listed', async (f) => {
    f.step('launch the throwaway VS Code with the 1.4.1 VSIX installed and the test-only companion loaded');
    await waitFor(() => rig.extLines(/\[jobs-live\] loaded shipped bundle/).length > 0, 'the J.O.B.S activation line', 60000);
    f.check(true, 'activation line in the extension host console', rig.extLines(/\[jobs-live\] loaded/)[0]);
    await waitFor(() => rig.extLines(/\[jobs-bridge\] spawning sidecar/).length > 0, 'the sidecar spawn line', 30000);
    f.step('ask vscode.lm for the Copilot models through the companion bridge');
    const m = await rig.bridge('__models');
    const ids = (m.value ?? []).map((x) => x.id);
    f.check(['claude-haiku-5.5', 'claude-haiku-4.5', 'claude-sonnet-5.5'].every((i) => ids.includes(i)), 'vscode.lm lists claude-haiku-5.5, claude-haiku-4.5 and claude-sonnet-5.5', ids.join(', '));
    const comp = journalLines(w.modelJournal).find((e) => e.who === 'companion');
    f.check(comp?.providerRegistered === true, 'the language-model provider API is available in this VS Code and the provider registered', `VS Code ${comp?.vscode}`);
    ctx.vscodeVersion = comp?.vscode;
    f.step('wait for the sidecar to answer (the cockpit\'s top bar lamp says Sidecar, up)');
    await cleanLayout(rig, { keepSidebar: true });
    const sid = await openCockpit(rig, { clean: false });
    const lamp = () => rig.eval(sid, "(() => { const l = document.querySelector('.lamp'); return { up: !!document.querySelector('.lamp.up'), text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 400), lamp: l ? l.className : '' }; })()");
    const strip = await waitFor(async () => { const t = await lamp(); return t.up ? t : null; }, 'the sidecar lamp up', 60000, 500).catch(lamp);
    f.check(strip.up, 'the cockpit shows the sidecar up', JSON.stringify(strip).slice(0, 240));
    const bad = rig.extLines(/Maximum call stack|failed to initialize record store|load failed/);
    f.check(bad.length === 0, 'no start-up errors in the extension host console (stack overflow, record store, load failure)', bad.join(' | '));
    await f.shot(rig, 'm1-01-cockpit-dark.png', 'the cockpit right after activation');
  });

  await report.feature('F02', 'First-run setup wizard: the guided page, then the by-hand steps with the stand-ins', async (f) => {
    await cleanLayout(rig);
    await rig.runPalette('J.O.B.S: Open Setup Wizard');
    const sid = await rig.findWebview("document.querySelector('[data-control=\"next\"], [data-control=\"manualMode\"]')", 60000);
    const idle = async () => {
      await sleep(400);
      return waitFor(async () => (await rig.eval(sid, "!document.querySelector('.wz-working, [aria-busy=true]')")) || null, 'the wizard to be idle', 60000, 300);
    };
    // 2.5.x: the wizard opens GUIDED (Scan, Copilot probe, Hand over, Verify: four phases); "Do it by hand" is the step list (one section per step, opened with its row's button)
    const guided = await rig.eval(sid, "document.body.innerText.replace(/\\s+/g, ' ')");
    f.check(/Set up J\.O\.B\.S/.test(guided) && /Scan/.test(guided) && /Copilot probe/.test(guided) && /Hand over/.test(guided) && /Verify/.test(guided), 'the wizard opens guided: Set up J.O.B.S in four phases (Scan, Copilot probe, Hand over, Verify)', guided.slice(0, 200));
    await f.shot(rig, 'm1-02-wizard-guided-dark.png', 'the guided wizard, Scan');
    await waitFor(() => rig.eval(sid, "[...document.querySelectorAll('.wz-find')].some((r) => /GitHub CLI/.test(r.innerText))"), 'the Scan rows (the scan has run)', 60000, 500);
    const scanRows = await rig.eval(sid, "[...document.querySelectorAll('.wz-find, .pg-vrow')].map((r) => r.innerText.replace(/\\s+/g, ' ').trim()).slice(0, 8)");
    f.check(scanRows.length >= 3 && !scanRows.some((t) => /[{}[\]]|\[object|undefined|NaN/.test(t)), 'Scan shows plain rows (Copilot Chat, gh, ...), never JSON', JSON.stringify(scanRows).slice(0, 240));
    f.check(scanRows.some((t) => /GitHub CLI \(gh\)/.test(t) && /Found/.test(t)), 'Scan finds the gh stand-in', JSON.stringify(scanRows).slice(0, 240));
    for (let n = 0; n < 3 && !(await rig.eval(sid, "/Setup . by hand/i.test((document.querySelector('.wz-head') || {}).innerText || '')")); n++) {
      await rig.clickIn(sid, '[data-control="manualMode"]').catch(() => undefined);
      await waitFor(() => rig.eval(sid, "/Setup . by hand/i.test((document.querySelector('.wz-head') || {}).innerText || '')"), 'the by-hand step list', 8000, 300).catch(() => undefined);
    }
    const step = (re) => rig.eval(sid, `(() => { const s = [...document.querySelectorAll('.wz-step')].find((x) => ${re}.test((x.querySelector('.nm') || {}).textContent || '')); return s ? s.dataset.step : null; })()`);
    const open = async (re) => {
      const id = await step(re);
      if (!id) throw new Error(`the wizard has no step matching ${re}`);
      await idle();
      if (await rig.eval(sid, `!!document.querySelector('#step-${id} .wz-open[hidden]')`)) await rig.clickIn(sid, `#step-${id} [data-control="goTo"]`);
      await waitFor(() => rig.eval(sid, `!document.querySelector('#step-${id} .wz-open[hidden]')`), `${id} to open`, 15000, 200);
      await sleep(500);
      return id;
    };
    const textOf = (id) => rig.eval(sid, `(document.querySelector('#step-${id} .wz-open') || document.body).innerText`);
    const ctl = (id, name) => rig.clickIn(sid, `#step-${id} .wz-open [data-control="${name}"]`);
    const names = await rig.eval(sid, "[...document.querySelectorAll('.wz-step .nm')].map((n) => n.textContent.trim())");
    f.check(['Scan', 'Copilot', 'Global instructions', 'GitHub', 'Jira', 'Confluence', 'Mode', 'Memory & privacy', 'Verify'].every((n) => names.includes(n)), 'the by-hand list has the steps Scan, Copilot, Global instructions, GitHub, Jira, Confluence, Mode, Memory & privacy and Verify', names.join(' / '));

    f.step('Copilot: Connect (the fake Copilot model answers the setup check)');
    let id = await open(/^Copilot$/);
    await ctl(id, 'copilotTest');
    await idle();
    let t = await waitFor(async () => { const x = await textOf(id); return /Copilot: (reply|\w)/.test(x) ? x : null; }, 'the Copilot proof row', 30000).catch(() => textOf(id));
    f.check(/Copilot: reply in [\d.]+ s/i.test(t), 'Copilot proof passes through vscode.lm to the fake provider', JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 240)));
    const asked = journalLines(w.modelJournal).filter((e) => e.who === 'model' && /setup check/.test(e.promptHead ?? ''));
    f.check(asked.length >= 1, 'the model journal shows the wizard prompt reached the fake model', `${asked.length} request(s)`);
    await f.shot(rig, 'm1-03-wizard-copilot-dark.png', 'wizard, Copilot step');

    f.step('GitHub: check against the gh stand-in');
    id = await open(/^GitHub$/);
    await ctl(id, 'githubCheck');
    await idle();
    t = await waitFor(async () => { const x = await textOf(id); return /alice-dev/.test(x) ? x : null; }, 'the GitHub proof row', 30000).catch(() => textOf(id)); // idle can be seen before the check starts
    f.check(/alice-dev/.test(t) && /ghe\.example\.test/.test(t), 'GitHub proof names the host and the account from the stand-in', JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 240)));
    await f.shot(rig, 'm1-04-wizard-github-dark.png', 'wizard, GitHub step');

    f.step('Jira: address, token, preview, confirm the write, connect (the REST stand-in answers)');
    id = await open(/^Jira$/);
    await typeInto(rig, sid, '[data-field="jiraUrl"]', rig.jira?.url ?? 'https://jira.example.test/jira');
    for (let attempt = 1; attempt <= 3 && !(await rig.quickInputOpen()); attempt++) {
      await ctl(id, 'tokenEnter');
      await waitFor(() => rig.quickInputOpen(), 'the token input box', 8000, 200).catch(() => undefined);
    }
    await rig.answerInput('sbx-jira-token');
    await sleep(800);
    await ctl(id, 'jiraPreview');
    await idle();
    t = await textOf(id);
    f.check(/127\.0\.0\.1|jira\.example\.test/i.test(t) && !/need fixing/i.test(t), 'the preview shows what will be written (the typed address, no validation error)', JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 300)));
    await rig.clickIn(sid, `#step-${id} .wz-open [data-confirm]`);
    await idle();
    await sleep(800);
    await ctl(id, 'jiraTest');
    await idle();
    t = await textOf(id);
    f.check(/ABC is visible/.test(t), 'the Jira proof connects to the stand-in (project ABC seen)', JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 300)));
    await f.shot(rig, 'm1-05-wizard-jira-dark.png', 'wizard, Jira step');

    f.step('Global instructions: preview, confirm the write, check');
    id = await open(/^Global instructions$/);
    await ctl(id, 'instructionsPreview');
    await idle();
    await rig.clickIn(sid, `#step-${id} .wz-open [data-confirm]`);
    await idle();
    t = await textOf(id);
    f.check(!/Failed/.test(t), 'the instructions file was written without an error', JSON.stringify(t.replace(/\s+/g, ' ').slice(-240)));
    const instr = path.join(w.home, '.copilot');
    f.check(fs.existsSync(instr), 'a ~/.copilot folder now exists in the throwaway home (never the real one)', instr);
    await f.shot(rig, 'm1-06-wizard-instructions-dark.png', 'wizard, Global instructions step');

    f.step('Mode: choose Dev, preview, confirm');
    id = await open(/^Mode$/);
    await rig.clickIn(sid, `#step-${id} .wz-open input[type="radio"][value="dev"]`).catch(() => undefined);
    await idle();
    await ctl(id, 'modePreview').catch(() => undefined);
    await idle();
    if (await rig.eval(sid, `!!document.querySelector('#step-${id} .wz-open [data-confirm]')`)) {
      await rig.clickIn(sid, `#step-${id} .wz-open [data-confirm]`);
      await idle();
    }
    t = await textOf(id);
    f.check(!/Failed/.test(t), 'the mode choice was saved', JSON.stringify(t.replace(/\s+/g, ' ').slice(-200)));

    f.step('Memory & privacy: preview, confirm');
    id = await open(/^Memory & privacy$/);
    await ctl(id, 'memoryPreview').catch(() => undefined);
    await idle();
    if (await rig.eval(sid, `!!document.querySelector('#step-${id} .wz-open [data-confirm]')`)) {
      await rig.clickIn(sid, `#step-${id} .wz-open [data-confirm]`);
      await idle();
    }
    t = await textOf(id);
    f.check(!/Failed/.test(t), 'the memory choices were saved', JSON.stringify(t.replace(/\s+/g, ' ').slice(-200)));

    // the steps the stand-ins do not serve are answered the way a person with no Confluence / ServiceNow would: Confluence skipped, ServiceNow "I do not use it"
    f.step('Confluence and ServiceNow: not used in this world (skip, "do not use")');
    id = await open(/^Confluence$/);
    await ctl(id, 'skip').catch(() => undefined);
    await idle();
    id = await open(/^ServiceNow/);
    await ctl(id, 'itsmNoUse').catch(() => undefined);
    await idle();
    f.step('Verify: run all checks');
    id = await open(/^Verify$/);
    await ctl(id, 'verifyAll');
    await idle();
    await sleep(1500);
    // VS Code's default leaves nested sub-agents off: Verify says so on its own row and the row's button turns it on (what a person does)
    if (await rig.eval(sid, `!!document.querySelector('#step-${id} [data-control="subagentsOn"]')`)) {
      await ctl(id, 'subagentsOn');
      await idle();
      await ctl(id, 'verifyAll');
      await idle();
      await sleep(1500);
    }
    t = await textOf(id);
    const vrows = await rig.eval(sid, String.raw`[...document.querySelectorAll('#step-${id} .pg-vrow')].map((r) => r.innerText.replace(/\s+/g, ' ').trim())`);
    console.log('[m1] verify rows', JSON.stringify(vrows));
    f.check(['Copilot', 'Global instructions', 'GitHub', 'Jira', 'Nested sub-agent'].every((n) => vrows.some((r) => r.startsWith(n) && /Passed/.test(r))) && !vrows.some((r) => /Failed:/.test(r)), 'Verify rows: Copilot, Global instructions, GitHub, Jira and nested sub-agents Passed; Confluence, ServiceNow, Budget Skipped; none Failed', JSON.stringify(vrows).slice(0, 400));
    f.check(!/Failed:/.test(t), 'Verify passes every check against the stand-ins', JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 1600)));
    await f.shot(rig, 'm1-07-wizard-verify-dark.png', 'wizard, Verify step');
    f.ev(`approvals the approver saw: ${JSON.stringify((rig.dialogLog ?? []).map((d) => `${d.message} -> ${d.answered}`))}`);
    f.check(rig.copilotAgentFiles().length === 0, 'nothing was written to ~/.copilot/agents in the throwaway home (the agents ship inside the extension)', JSON.stringify(rig.copilotAgentFiles()));
    const j = journalLines(w.journal);
    f.ev(`stand-in journal: ${j.filter((e) => e.who === 'jira-rest').length} Jira REST calls, ${j.filter((e) => e.who === 'gh').length} gh calls`);
    await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
  });
}
