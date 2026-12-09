import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_CHAT_TEMPLATE } from '../chat/core.js';
import {
  EXPOSED_MARKER,
  EXPOSE_CANCEL_LABEL,
  EXPOSE_CONFIRM_LABEL,
  EXPOSE_DETAILS_LABEL,
  ExposeEngine,
  OPEN_BACKUP,
  OPEN_SETTINGS,
  RELOAD_WINDOW,
  classifyConfigWriteError,
  configWriteMessage,
  SHOW_EDITS,
  exposeWarning,
  fetchChatTemplate,
  resolveRoot,
  type ExposeHost,
  type ExposeLoad,
} from './core.js';

interface Calls {
  info: { message: string; buttons: string[] }[];
  warn: { message: string; buttons: string[] }[];
  revealed: string[];
  opened: string[];
  markdown: string[];
  enabled: boolean[];
  modals: { message: string; detail: string; buttons: string[] }[];
  markerCleared: string[];
  exposedMarker: boolean[];
  reloads: number;
  settingsOpened: number;
}

function host(over: Partial<ExposeHost> & { answer?: string; pick?: string | undefined; marker?: boolean; on?: boolean } = {}): { host: ExposeHost; calls: Calls } {
  const calls: Calls = { info: [], warn: [], revealed: [], opened: [], markdown: [], enabled: [], modals: [], markerCleared: [], exposedMarker: [], reloads: 0, settingsOpened: 0 };
  const { answer, marker, on, ...overrides } = over;
  const pick = 'pick' in over ? over.pick : EXPOSE_CONFIRM_LABEL;
  delete (overrides as { pick?: unknown }).pick;
  let enabledNow = on ?? true;
  let markerNow = marker ?? false;
  let exposedNow = false;
  const h: ExposeHost = {
    homeDir: () => '/home/u',
    extensionVersion: () => '2.0.0',
    enabled: () => enabledNow,
    configuredPath: () => '',
    setEnabled: async (v) => {
      enabledNow = v;
      calls.enabled.push(v);
    },
    exposedMarker: () => exposedNow,
    setExposedMarker: (_root, on) => {
      exposedNow = on;
      calls.exposedMarker.push(on);
    },
    sourceDir: () => '/ext/source',
    reloadWindow: async () => void (calls.reloads += 1),
    openUserSettings: async () => void (calls.settingsOpened += 1),
    routeSeed: () => ({ repos: [{ name: 'acme/web' }] }),
    info: async (message, ...buttons) => {
      calls.info.push({ message, buttons });
      return answer;
    },
    warn: async (message, ...buttons) => {
      calls.warn.push({ message, buttons });
      return answer;
    },
    modal: async (message, detail, buttons) => {
      calls.modals.push({ message, detail, buttons });
      return pick;
    },
    hasUninstallMarker: () => markerNow,
    clearUninstallMarker: (root) => {
      markerNow = false;
      calls.markerCleared.push(root);
    },
    reveal: async (p) => void calls.revealed.push(p),
    openFile: async (p) => void calls.opened.push(p),
    openMarkdown: async (t) => void calls.markdown.push(t),
    log: () => undefined,
    ...overrides,
  };
  return { host: h, calls };
}

const loaded = (over: Partial<ExposeLoad> = {}): ExposeLoad => ({ status: 'loaded', root: '/home/u/.copilot/jobs', version: '2.0.0', overrides: [], warnings: [], repos: 0, ...over });

test('the exposed folder path: ~ is the home folder, relative paths are refused', () => {
  assert.equal(resolveRoot('', '/home/u'), join('/home/u', '.copilot/jobs'));
  assert.equal(resolveRoot('~/x/jobs', '/Users/me'), join('/Users/me', 'x/jobs'));
  assert.equal(resolveRoot('relative/dir', '/home/u'), undefined);
});

test('Expose Mechanism does nothing without the exact confirming button of the warning', async () => {
  // Cancel, a dismissed dialog, the old label and a near-miss never proceed.
  for (const pick of [EXPOSE_CANCEL_LABEL, undefined, 'Expose Mechanism', 'Expose the earlier tool', 'I understand - expose the mechanism', '', 'i understand — expose the mechanism']) {
    const { host: h, calls } = host({ pick });
    const requests: string[] = [];
    const engine = new ExposeEngine(h, { request: async (m) => (requests.push(m), {}) as never });
    assert.equal(await engine.expose(), false, `pick ${JSON.stringify(pick)}`);
    assert.deepEqual(requests.filter((m) => m !== 'hardline/plan'), [], `pick ${JSON.stringify(pick)}: the plan is only read, nothing is written`);
    assert.deepEqual(calls.enabled, []);
    assert.equal(calls.info.length + calls.warn.length, 0, 'no toast either');
  }
});

test('the warning is a modal dialog, Cancel first (the safe default), short; the full text says every required thing plainly, one click away', async () => {
  const { host: h, calls } = host({ pick: EXPOSE_CANCEL_LABEL });
  await new ExposeEngine(h, { request: async () => ({}) as never }).expose();
  assert.equal(calls.modals.length, 1, 'one modal dialog');
  const [m] = calls.modals;
  assert.deepEqual(m!.buttons, [EXPOSE_CANCEL_LABEL, EXPOSE_DETAILS_LABEL, EXPOSE_CONFIRM_LABEL]);
  assert.equal(EXPOSE_CONFIRM_LABEL, 'I understand \u2014 expose the mechanism');
  // The dialog fits on screen (its buttons stay reachable) and still says the three things that matter.
  assert.ok(m!.detail.split('\n').length <= 8, m!.detail);
  assert.match(m!.detail, /cannot be undone from inside J\.O\.B\.S/);
  assert.match(m!.detail, /runs LIVE/);
  assert.match(m!.detail, /safety rules hold only as far as your edits leave them/);
  // Read the full details opens the whole text in a tab, then asks the same short question again.
  let n = 0;
  const reading = host({});
  reading.host.modal = async (message, detail, buttons) => (reading.calls.modals.push({ message, detail, buttons }), ++n === 1 ? EXPOSE_DETAILS_LABEL : EXPOSE_CANCEL_LABEL);
  assert.equal(await new ExposeEngine(reading.host, { request: async () => ({}) as never }).expose(), false);
  assert.equal(reading.calls.modals.length, 2, 'asked again after the details');
  const text = `${m!.message}\n${reading.calls.markdown[0]}`;
  assert.match(text, /test environment for people who want to experiment and tune J\.O\.B\.S/);
  assert.match(text, /J\.O\.B\.S will run from the exposed files from now on, at your own risk/);
  assert.match(text, /cannot be undone from inside J\.O\.B\.S/i);
  assert.match(text, /only way back is to uninstall and reinstall J\.O\.B\.S/);
  assert.match(text, /may break setup work you have in progress/);
  assert.match(text, /Updates back up your edits, then replace the shipped files/);
  assert.match(exposeWarning('/x'), /\/x/);
});

test('Expose Mechanism exports through the sidecar, seeds repos, and turns the setting on', async () => {
  const { host: h, calls } = host();
  let sent: Record<string, unknown> = {};
  const engine = new ExposeEngine(h, {
    request: async (m, p) => {
      assert.equal(m, 'expose/export');
      sent = p as Record<string, unknown>;
      return { ok: true, report: { root: '/r', written: [], backup: null }, load: loaded() } as never;
    },
  });
  assert.equal(await engine.expose(), true);
  assert.equal(sent.version, '2.0.0');
  assert.equal(sent.home, '/home/u');
  assert.deepEqual(sent.routeConfig, { repos: [{ name: 'acme/web' }] });
  assert.deepEqual(calls.enabled, [true]);
  assert.ok(calls.info[0]!.buttons.includes('Open exposed folder'));
});

test('a failed export says so and does not turn the setting on', async () => {
  const { host: h, calls } = host();
  const engine = new ExposeEngine(h, { request: async () => ({ ok: false, error: 'cannot create the backup folder' }) as never });
  assert.equal(await engine.expose(), false);
  assert.deepEqual(calls.enabled, []);
  assert.match(calls.warn[0]!.message, /cannot create the backup folder/);
});

test('after a new VSIX the person is told about the backup and can open it or see MY-EDITS', async () => {
  const { host: h, calls } = host({ answer: SHOW_EDITS });
  const seen: string[] = [];
  const engine = new ExposeEngine(h, {
    request: async (m) => {
      seen.push(m);
      if (m === 'expose/upgrade') {
        return { status: 'upgraded', report: { version: '2.0.0', backup: { dir: '/b/20261002T101530Z', my_edits: '/b/20261002T101530Z/MY-EDITS.md', edited: ['prompts/dev-refine.prompt.md'] } } } as never;
      }
      return loaded() as never;
    },
  });
  await engine.onActivate();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen, ['expose/upgrade', 'expose/load']);
  assert.deepEqual(calls.info[0]!.buttons, [OPEN_BACKUP, SHOW_EDITS]);
  assert.match(calls.info[0]!.message, /backed up first/);
  assert.deepEqual(calls.opened, ['/b/20261002T101530Z/MY-EDITS.md']);
});

test('a failed backup is a warning that says nothing was overwritten', async () => {
  const { host: h, calls } = host();
  const engine = new ExposeEngine(h, { request: async (m) => (m === 'expose/upgrade' ? ({ status: 'backup-failed', error: 'disk full' } as never) : (loaded() as never)) });
  await engine.onActivate();
  assert.match(calls.warn[0]!.message, /NOTHING was overwritten/);
  assert.match(calls.warn[0]!.message, /disk full/);
});

test('nothing is upgraded when the setting is off', async () => {
  const { host: h } = host({ enabled: () => false });
  const seen: string[] = [];
  await new ExposeEngine(h, { request: async (m) => (seen.push(m), loaded({ status: 'disabled' }) as never) }).onActivate();
  assert.deepEqual(seen, ['expose/load']);
});

test('an invalid exposed file is a visible warning naming the file and the problem, once', async () => {
  const { host: h, calls } = host();
  const report = loaded({ warnings: [{ file: 'prompts/dev-refine.prompt.md', problem: 'required placeholder(s) missing from the body: {{TICKET_ID}}' }] });
  const engine = new ExposeEngine(h, { request: async () => report as never });
  await engine.load();
  await engine.load();
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0]!.message, /prompts\/dev-refine\.prompt\.md/);
  assert.match(calls.warn[0]!.message, /TICKET_ID/);
});

test('there is no in-app reset: no engine method, no command in package.json, the old id only answers with the way back', () => {
  assert.equal((ExposeEngine.prototype as unknown as Record<string, unknown>).reset, undefined);
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { commands: { command: string; title: string }[] } };
  assert.ok(!pkg.contributes.commands.some((c) => /reset/i.test(c.command) || /reset to built-in/i.test(c.title)));
  const index = readFileSync(join(__dirname, 'index.ts'), 'utf8');
  assert.match(index, /registerCommand\('jobs\.exposeMechanism'/);
  assert.match(index, /registerCommand\('jobs\.exposeLegacy'/, 'old id kept as an alias');
  assert.match(index, /registerCommand\('jobs\.resetExpose'[\s\S]{0,200}no reset any more/);
  assert.ok(!/engine\.reset/.test(index));
});

test('after a reinstall (marker present) the first activation backs up, un-exposes, clears the marker and says where the backup is', async () => {
  const { host: h, calls } = host({ marker: true, answer: SHOW_EDITS });
  const seen: { m: string; p: Record<string, unknown> }[] = [];
  const engine = new ExposeEngine(h, {
    request: async (m, p) => {
      seen.push({ m, p: p as Record<string, unknown> });
      if (m === 'expose/unexpose') return { ok: true, backup: { dir: '/b/20261002T101530Z', my_edits: '/b/20261002T101530Z/MY-EDITS.md', edited: ['models.json'] } } as never;
      return loaded({ status: 'disabled' }) as never;
    },
  });
  await engine.onActivate();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen.map((x) => x.m), ['expose/unexpose', 'hardline/restorable', 'expose/load'], 'backup first, then the offer to restore the moved-aside setup, no upgrade once it is off');
  assert.deepEqual(calls.enabled, [false], 'jobs.expose.enabled turned off');
  assert.deepEqual(calls.markerCleared, [join('/home/u', '.copilot/jobs')], 'marker removed');
  assert.equal(seen[2]!.p.enabled, false, 'loaded as contained');
  assert.match(calls.info[0]!.message, /back to the contained version/);
  assert.match(calls.info[0]!.message, /\/b\/20261002T101530Z/);
  assert.match(calls.info[0]!.message, /cleared so this version starts clean/);
  assert.deepEqual(calls.info[0]!.buttons, [OPEN_BACKUP, SHOW_EDITS]);
  assert.deepEqual(calls.opened, ['/b/20261002T101530Z/MY-EDITS.md']);
  // It ran once: a second activation finds no marker and asks the sidecar for nothing of the sort.
  seen.length = 0;
  await engine.onActivate();
  assert.ok(!seen.some((x) => x.m === 'expose/unexpose'));
});

test('without a marker nothing is un-exposed; a failed backup keeps the marker and the setting', async () => {
  const none = host();
  const seen: string[] = [];
  await new ExposeEngine(none.host, { request: async (m) => (seen.push(m), loaded() as never) }).onActivate();
  assert.ok(!seen.includes('expose/unexpose'));
  const { host: h, calls } = host({ marker: true });
  await new ExposeEngine(h, { request: async (m) => (m === 'expose/unexpose' ? ({ ok: false, error: 'disk full' } as never) : (loaded() as never)) }).onActivate();
  assert.deepEqual(calls.enabled, []);
  assert.deepEqual(calls.markerCleared, []);
  assert.match(calls.warn[0]!.message, /disk full/);
  assert.match(calls.warn[0]!.message, /nothing was changed/);
});

test('Export my edits opens the report, or says nothing is exposed', async () => {
  const { host: h, calls } = host();
  const engine = new ExposeEngine(h, { request: async (m) => (m === 'expose/status' ? { exposed: true } : { markdown: '# edits', count: 1 }) as never });
  await engine.exportEdits();
  assert.deepEqual(calls.markdown, ['# edits']);
  const none = host();
  await new ExposeEngine(none.host, { request: async () => ({ exposed: false }) as never }).exportEdits();
  assert.equal(none.calls.markdown.length, 0);
  assert.match(none.calls.info[0]!.message, /Nothing is exposed/);
});

test('the built-in chat template in TypeScript is the Rust prompt file, byte for byte', () => {
  const file = readFileSync(join(__dirname, '..', '..', '..', 'jobs-expose', 'prompts', 'chat-system.txt'), 'utf8');
  assert.equal(DEFAULT_CHAT_TEMPLATE, file.replace(/\r\n/g, '\n'));
});

test('the chat template is taken from the sidecar only when it keeps both placeholders', async () => {
  assert.equal(await fetchChatTemplate({ request: async () => ({ template: 'A {{CONTEXT}} B {{QUESTION}}' }) as never }), 'A {{CONTEXT}} B {{QUESTION}}');
  assert.equal(await fetchChatTemplate({ request: async () => ({ template: 'no placeholders' }) as never }), undefined);
  assert.equal(await fetchChatTemplate({ request: async () => Promise.reject(new Error('down')) }), undefined);
});

test('the wizard ends with an Expose Mechanism button and the Settings page has the expose buttons but no reset', async () => {
  const { wizardFixtureView } = await import('../wizard/wizardFixtures.js');
  const { renderWizardBody } = await import('../wizard/wizardRender.js');
  const { buildSettingsHtml } = await import('../wizard/settingsHtml.js');
  const body = renderWizardBody(wizardFixtureView('fresh'));
  assert.match(body, /data-control="exposeMechanism"[^>]*>Expose Mechanism<\/button>/);
  assert.ok(body.lastIndexOf('exposeMechanism') > body.lastIndexOf('data-control="next"'), 'the button comes after the step buttons');
  const html = buildSettingsHtml([], { read: () => ({ value: undefined, userSet: false, overridden: false }), write: async () => undefined });
  for (const op of ['expose', 'open', 'mechanism']) assert.ok(html.includes(`data-expose="${op}"`), op);
  assert.ok(!html.includes('data-expose="reset"') && !/Reset to built-in/.test(html), 'no in-app reset');
  assert.ok(html.includes('Expose Mechanism') && html.includes('Open exposed folder'));
  assert.ok(!html.includes(EXPOSED_MARKER), 'no marker while not exposed');
});

test('the marker "Exposed mechanism: test environment" renders on the settings page while exposed, and not otherwise', async () => {
  assert.equal(EXPOSED_MARKER, 'Exposed mechanism: test environment');
  const { buildSettingsHtml } = await import('../wizard/settingsHtml.js');
  const store = (on: boolean) => ({ read: (k: string) => ({ value: k === 'jobs.expose.enabled' ? on : undefined, userSet: false, overridden: false }), write: async () => undefined });
  assert.ok(buildSettingsHtml([], store(true)).includes(`<p class="exposed-marker" role="status">${EXPOSED_MARKER}</p>`));
  assert.ok(!buildSettingsHtml([], store(false)).includes(EXPOSED_MARKER));
});

test('package.json declares the expose commands and both settings with a title and description', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
    contributes: { commands: { command: string; title: string }[]; configuration: { properties: Record<string, { title?: string; markdownDescription?: string; description?: string }> } };
  };
  const cmds = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const c of ['jobs.exposeMechanism', 'jobs.openMechanism', 'jobs.openExposedFolder', 'jobs.exportMyEdits']) assert.ok(cmds.has(c), c);
  assert.equal(pkg.contributes.commands.find((c) => c.command === 'jobs.exposeMechanism')!.title, 'J.O.B.S: Expose Mechanism');
  assert.ok(pkg.contributes.commands.find((c) => c.command === 'jobs.exportMyEdits')!.title.includes('Export my edits for source'));
  for (const k of ['jobs.expose.enabled', 'jobs.expose.path']) {
    const s = pkg.contributes.configuration.properties[k]!;
    assert.ok(s.title && (s.markdownDescription || s.description), k);
  }
});

// ---- the `.enabled` write: the marker is the truth, the setting a mirror (fake host that throws)

const exportOk = { request: async () => ({ ok: true, report: { root: '/r', written: [], backup: null }, load: loaded() }) as never };
const NOT_REGISTERED = 'Unable to write to User Settings because jobs.expose.enabled is not a registered configuration.';

const WRITE_FAILURES: [string, Error, string, RegExp][] = [
  ['the key is not registered (extension updated, window not reloaded)', new Error(NOT_REGISTERED), 'unregistered', /reload the window/i],
  ['the settings file has errors', new Error('Unable to write into user settings. Please open the user settings to correct errors/warnings in it and try again.'), 'invalid-settings', /has errors/i],
  ['the settings file has unsaved changes', new Error('Unable to write into user settings because the file has unsaved changes. Please save the user settings file first and then try again.'), 'unsaved-settings', /unsaved changes/i],
  ['the settings file changed underneath', new Error('Unable to write into user settings because the contents of the file are newer.'), 'modified', /changed while/i],
  ['a system policy locks the setting', new Error('Unable to write jobs.expose.enabled because it is configured in system policy.'), 'policy', /system policy/i],
  ['no workspace is open', new Error('Unable to write into workspace settings because no workspace is opened.'), 'no-workspace', /no workspace is open/i],
  ['the file system refuses', new Error("EACCES: permission denied, open 'settings.json'"), 'file-system', /could not write your user settings/i],
  ['anything else', new Error('boom'), 'unknown', /refused to write/i],
];

for (const [label, err, kind, text] of WRITE_FAILURES) {
  test(`a settings write that fails because ${label} still exposes, names the cause and offers Reload Window`, async () => {
    assert.equal(classifyConfigWriteError(err).kind, kind);
    const { host: h, calls } = host({
      setEnabled: async () => {
        throw err;
      },
      answer: RELOAD_WINDOW,
    });
    const engine = new ExposeEngine(h, exportOk);
    assert.equal(await engine.expose(), true, 'expose completes');
    assert.deepEqual(calls.exposedMarker, [true], 'the marker is written');
    const warn = calls.warn.find((w) => w.buttons.includes(RELOAD_WINDOW));
    assert.ok(warn, 'one message with a Reload Window button');
    assert.match(warn.message, text);
    assert.ok(warn.message.includes(err.message), 'the raw cause is quoted');
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.reloads, 1, 'the button reloads the window');
    assert.equal(calls.info.length, 1, 'the success message is still shown');
  });
}

test('a settings write error carrying a code or name is classified without its message', () => {
  assert.equal(classifyConfigWriteError(Object.assign(new Error('x'), { code: 'ERROR_UNKNOWN_KEY' })).kind, 'unregistered');
  assert.equal(classifyConfigWriteError(Object.assign(new Error('x'), { name: 'ERROR_CONFIGURATION_FILE_DIRTY' })).kind, 'unsaved-settings');
  assert.equal(classifyConfigWriteError('not an Error').kind, 'unknown');
  assert.match(configWriteMessage({ kind: 'unknown', cause: 'c' }), /marker/);
});

test('a broken or unsaved settings file also offers to open the user settings', async () => {
  const { host: h, calls } = host({
    setEnabled: async () => {
      throw new Error('Unable to write into user settings. Please open the user settings to correct errors/warnings in it and try again.');
    },
    answer: OPEN_SETTINGS,
  });
  await new ExposeEngine(h, exportOk).expose();
  assert.deepEqual(calls.warn[0]!.buttons, [RELOAD_WINDOW, OPEN_SETTINGS]);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.settingsOpened, 1);
});

test('the marker is the truth: with the setting stuck off the sidecar is still told it is enabled, and the mirror is retried quietly', async () => {
  const { host: h, calls } = host({ on: false });
  h.setExposedMarker('/home/u/.copilot/jobs', true);
  let mirrored = 0;
  h.setEnabled = async () => {
    mirrored += 1;
    throw new Error(NOT_REGISTERED);
  };
  const seen: Record<string, unknown>[] = [];
  const engine = new ExposeEngine(h, {
    request: async (m, p) => {
      seen.push({ m, ...(p as object) });
      return (m === 'expose/upgrade' ? { status: 'unchanged' } : loaded()) as never;
    },
  });
  await engine.onActivate();
  assert.equal(seen.find((s) => s.m === 'expose/load')!.enabled, true);
  assert.ok(seen.some((s) => s.m === 'expose/upgrade'), 'upgrades run from the marker alone');
  assert.equal(mirrored, 1, 'the mirror is retried');
  assert.equal(calls.warn.length, 0, 'the retry is silent');
});

test('without the marker and with the setting off nothing is exposed; a legacy setting-only exposure still counts', async () => {
  const off = host({ on: false });
  const seen: Record<string, unknown>[] = [];
  const sidecar = { request: async (_m: string, p: unknown) => (seen.push(p as Record<string, unknown>), loaded()) as never };
  await new ExposeEngine(off.host, sidecar).load();
  assert.equal(seen[0]!.enabled, false);
  const legacy = host({ on: true });
  await new ExposeEngine(legacy.host, sidecar).load();
  assert.equal(seen[1]!.enabled, true);
});

test('after a reinstall whose setting write fails: the exposed marker is removed, the load is disabled and the uninstall marker stays for a retry', async () => {
  const { host: h, calls } = host({
    marker: true,
    setEnabled: async () => {
      throw new Error(NOT_REGISTERED);
    },
  });
  h.setExposedMarker('/home/u/.copilot/jobs', true);
  const seen: Record<string, unknown>[] = [];
  const engine = new ExposeEngine(h, {
    request: async (m, p) => {
      seen.push({ m, ...(p as object) });
      return (m === 'expose/unexpose' ? { ok: true, backup: null } : loaded()) as never;
    },
  });
  await engine.onActivate();
  assert.deepEqual(calls.markerCleared, [], 'the uninstall marker stays so the next start retries');
  assert.equal(h.exposedMarker('/home/u/.copilot/jobs'), false);
  assert.equal(seen.find((s) => s.m === 'expose/load')!.enabled, false, 'a stuck-on setting cannot switch it back on');
  assert.ok(calls.warn.some((w) => w.buttons.includes(RELOAD_WINDOW)));
});

test('the real marker helpers write and remove only the .exposed file', async () => {
  const { mkdtempSync, existsSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { hasExposedMarker, setExposedMarker } = await import('./marker.js');
  const root = mkdtempSync(join(tmpdir(), 'jobs-exposed-'));
  try {
    writeFileSync(join(root, 'models.json'), '{}');
    assert.equal(hasExposedMarker(root), false);
    setExposedMarker(root, true);
    assert.equal(hasExposedMarker(root), true);
    setExposedMarker(root, false);
    assert.equal(hasExposedMarker(root), false);
    assert.ok(existsSync(join(root, 'models.json')), 'nothing else is touched');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- Expose Everything: the source rides along, and the warning says what that means

test('Expose and the upgrade check hand the packaged source folder to the sidecar', async () => {
  const sent: Record<string, Record<string, unknown>> = {};
  const { host: h } = host();
  h.setExposedMarker('/home/u/.copilot/jobs', true);
  const engine = new ExposeEngine(h, {
    request: async (m, p) => {
      sent[m] = p as Record<string, unknown>;
      return (m === 'expose/export' ? { ok: true, report: { root: '/r', written: [], backup: null }, load: loaded() } : m === 'expose/upgrade' ? { status: 'unchanged' } : loaded()) as never;
    },
  });
  await engine.expose();
  await engine.onActivate();
  assert.equal(sent['expose/export']!.sourceDir, '/ext/source');
  assert.equal(sent['expose/upgrade']!.sourceDir, '/ext/source');
});

test('a source copy that could not be written is told by name, and the rest of the exposure stands', async () => {
  const { host: h, calls } = host({ answer: 'Open exposed folder' });
  const engine = new ExposeEngine(h, {
    request: async () => ({ ok: true, report: { root: '/r', written: [], backup: null }, source: { error: 'cannot copy a.rs: disk full' }, load: loaded() }) as never,
  });
  assert.equal(await engine.expose(), true);
  const warn = calls.warn.find((w) => /source into the exposed folder/.test(w.message));
  assert.ok(warn, 'a warning names the source problem');
  assert.match(warn.message, /disk full/);
  assert.deepEqual(calls.exposedMarker, [true]);
});

test('the warning says the source is exposed and runs live, that the compiled-in guarantees no longer hold, needs cargo and node, and how a rebuild is marked', () => {
  const w = exposeWarning('/x');
  assert.match(w, /source \(Rust and TypeScript\) is exposed too, and it runs LIVE/);
  assert.match(w, /compiled-in guarantees no longer hold once the source is editable/);
  assert.match(w, /LIVE: running from exposed source/);
  assert.match(w, /needs cargo, node and npm/);
  assert.match(w, /executes the code you edit/);
  assert.match(w, /locally built from edited source/);
  assert.match(w, /\/x\/source with an untouched copy in \/x\/\.shipped\/source/);
});
