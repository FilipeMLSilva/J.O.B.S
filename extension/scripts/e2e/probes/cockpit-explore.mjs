// Throwaway exploration: boots the rig, opens the cockpit and dumps its rows. Usage: node scripts/e2e/probes/cockpit-explore.mjs
import fs from 'node:fs';
import path from 'node:path';
import { sleep, extRoot, labRoot } from '../rig.mjs';
import { boot } from '../boot.mjs';
import { cleanLayout } from '../ui.mjs';
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
const out = path.join(extRoot, 'e2e-output', `explore-${Date.now()}`);
fs.mkdirSync(out, { recursive: true });
const session = await boot({ vsix: path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`), overlay: true, screen: 'primary' });
const { rig } = session;
try {
  await sleep(6000);
  await cleanLayout(rig, { keepSidebar: true });
  await rig.runPalette('J.O.B.S: Open the cockpit');
  const sid = await rig.findWebview("document.querySelector('.shell')", 40000);
  await sleep(6000);
  console.log(await rig.eval(sid, String.raw`[...document.querySelectorAll('.row')].map(r => r.className + ' | ' + r.innerText.replace(/\s+/g,' ')).join(' // ')`));
  console.log(await rig.eval(sid, String.raw`document.querySelector('.top').innerText.replace(/\s+/g,' ')`));
  await rig.shot(path.join(out, 'cockpit.png'));
  console.log(out);
} catch (e) { console.log('ERR', e.stack); }
await session.shutdown(out);
