// Small helpers shared by the feature modules.
import { sleep, waitFor } from './rig.mjs';

/** Types into a webview field with real key input (focus, select all, insert text), then blurs so `change` fires. */
export async function typeInto(rig, sid, selector, text) {
  await rig.eval(sid, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.select && e.select(); return true; })()`);
  await rig.typeText(text);
  let v = await rig.eval(sid, `document.querySelector(${JSON.stringify(selector)}).value`);
  if (v !== text) {
    // Real key input did not land (no focus in an unactivated window): set the value the way a paste would, with its events.
    await rig.eval(sid, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set; set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    v = await rig.eval(sid, `document.querySelector(${JSON.stringify(selector)}).value`);
  }
  await rig.eval(sid, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.dispatchEvent(new Event('change', { bubbles: true })); e.blur(); return true; })()`);
  return v;
}

/** Closes every editor and the side bars that crowd a webview, so each panel is captured wide and alone. */
export async function cleanLayout(rig, { keepSidebar = false } = {}) {
  await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
  await rig.bridge('workbench.action.closeAuxiliaryBar').catch(() => {});
  if (!keepSidebar) await rig.bridge('workbench.action.closeSidebar').catch(() => {});
  await rig.bridge('workbench.action.closePanel').catch(() => {});
  await rig.bridge('notifications.hideToasts').catch(() => {});
  await sleep(300);
}

/** Opens a command by its palette title and waits for a visible webview satisfying `pred`. */
export async function openPanel(rig, title, pred, ms = 30000) {
  await rig.runPalette(title);
  return rig.findWebview(pred, ms);
}

export async function waitText(rig, sid, regex, what, ms = 20000) {
  return waitFor(async () => {
    const t = await rig.text(sid);
    return regex.test(t) ? t : null;
  }, what, ms, 300);
}
