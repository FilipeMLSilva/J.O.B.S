import fs from 'node:fs';
import path from 'node:path';
import { sleep, extRoot, labRoot, here } from '../rig.mjs';
import { boot } from '../boot.mjs';
import * as W from '../worlds.mjs';
import { settleLayout, openCockpit } from '../cockpit-ui.mjs';
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
const out = path.join(extRoot, 'e2e-output', `debug-${Date.now()}`);
fs.mkdirSync(out, { recursive: true });
const session = await boot({ vsix: path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`), overlay: true, screen: 'primary', launchArgs: [`--extensionDevelopmentPath=${path.join(here, 'probes', 'chat-switch-ext')}`] });
const { rig, w } = session;
const pcs = async () => ((await rig.bridge('pcs.log', [], {}, 20000)).value ?? []).filter((e) => e.who === 'participant').length;
const view = () => rig.wbEval("[...document.querySelectorAll('.interactive-session, .chat-widget')].map((e) => e.innerText).join(' ').replace(/\s+/g, ' ').slice(-260)");
try {
  await settleLayout(rig);
  await rig.bridge('jobs.openItemChat', [{ role: 'dev', key: 'ABC-110' }]);
  await sleep(6000);
  console.log('opened; view:', await view());
  const id = /handoff (h-[A-Za-z0-9-]+)/.exec(await rig.wbEval("[...document.querySelectorAll('.interactive-session, .chat-widget')].map((e) => e.innerText).join(' ')"))?.[1];
  console.log('id', id);
  const tries = {
    A: async () => rig.bridge('workbench.action.chat.open', [{ query: `@pcs HANDOFF ${id}`, modelSelector: { vendor: 'pcs', id: 'pcs-model' } }]),
    B: async () => { await rig.bridge('workbench.action.chat.open', [{ query: `@pcs HANDOFF ${id}`, mode: 'agent', modelSelector: { vendor: 'pcs', id: 'pcs-model' } }]); },
    C: async () => { await rig.bridge('workbench.action.chat.focusInput'); await sleep(500); await rig.typeText(`@pcs HANDOFF ${id}`); await sleep(400); await rig.enter(); },
  };
  for (const k of Object.keys(tries)) {
    const n0 = await pcs();
    await tries[k]().catch((e) => console.log(k, 'err', e.message));
    await sleep(6000);
    console.log(k, 'participant calls', n0, '->', await pcs(), '| view:', await view());
  }
  await rig.shot(path.join(out, 'after.png'));
} catch (e) { console.log('ERR', e.stack); }
await session.shutdown(out);
