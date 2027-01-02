//

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { assertWired } from '../testWired.js';

const SRC = path.join(__dirname, '..');
const ROOT = path.join(SRC, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  contributes: { commands: { command: string; title: string }[]; viewsContainers?: { secondarySidebar: { id: string }[] }; views?: unknown; menus: { commandPalette: { command: string; when?: string }[]; 'view/title'?: unknown }; configuration: { properties: Record<string, unknown> } };
};

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const files = sources(SRC);
const all = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const code = (text: string): string => text.replace(/^\s*\/\/.*$/gm, '').replace(/\s+\/\/ .*$/gm, '');

/** The text of a `registerCommand('<id>', ...)` call, up to the next registerCommand or the end of the subscriptions list. */
function handlerOf(id: string): string | undefined {
  const at = all.indexOf(`registerCommand('${id}'`);
  if (at < 0) return undefined;
  const rest = all.slice(at);
  const next = rest.slice(10).search(/registerCommand\('jobs\./);
  return code(next < 0 ? rest.slice(0, 600) : rest.slice(0, next + 10));
}

test('no cut screen is registered: no webview panel or view of the old viewers, the Inbox, Home, the Briefing, the Notifications history or the sidebar', () => {
  const panels = [...all.matchAll(/createWebviewPanel\(\s*'([^']+)'/g)].map((m) => m[1]!).sort();
  for (const cut of ['jobs.prs', 'jobs.tickets', 'jobs.inbox', 'jobs.ticket', 'jobs.home', 'jobs.briefing', 'jobs.notifications']) assert.ok(!panels.includes(cut), `${cut} is not a panel any more`);
  assert.match(fs.readFileSync(path.join(SRC, 'cockpit', 'panel.ts'), 'utf8'), /const VIEW_TYPE = 'jobs\.cockpit';[\s\S]*createWebviewPanel\(VIEW_TYPE/, 'the cockpit is (its panel type is a constant)');
  assert.deepEqual([...all.matchAll(/registerWebviewViewProvider\(\s*([A-Z_]+)/g)].map((m) => m[1]), ['SIDE_VIEW'], 'the only view provider is the cockpit\'s');
  assert.match(fs.readFileSync(path.join(SRC, 'cockpit', 'panel.ts'), 'utf8'), /const SIDE_VIEW = 'jobs\.cockpitView';/);
  assert.doesNotMatch(all, /workbench\.view\.extension\.jobs/, 'nothing opens the activity-bar container');
  assert.deepEqual(Object.keys(pkg.contributes.viewsContainers ?? {}), ['secondarySidebar'], 'no activity-bar container in package.json');
  assert.deepEqual(pkg.contributes.viewsContainers!.secondarySidebar.map((c) => c.id), ['jobs-cockpit']);
  assert.deepEqual(pkg.contributes.views, { 'jobs-cockpit': [{ type: 'webview', id: 'jobs.cockpitView', name: 'J.O.B.S', icon: 'media/jobs.svg', when: 'config.jobs.cockpit.openIn == sidebar' }] }, 'no jobs.pipeline view in package.json');
  assert.equal(pkg.contributes.menus['view/title'], undefined);
  for (const gone of ['home', 'briefing/panel.ts', 'briefing/index.ts', 'briefing/webviewHtml.ts', 'ui/pipelineView.ts', 'ui/pipelineHtml.ts', 'ui/pipelineModel.ts', 'notify/bellHtml.ts', 'inbox/render.ts', 'inbox/feedRender.ts', 'viewers/html.ts', 'viewers/ticketsHtml.ts', 'viewers/viewerHead.ts']) {
    assert.equal(fs.existsSync(path.join(SRC, gone)), false, `${gone} was cut`);
  }
});

test('every command that opened a cut screen is still contributed and registered, and now opens the cockpit', () => {
  const opens: Record<string, RegExp> = {
    'jobs.openPrs': /'jobs\.openCockpit', \{ filter: 'prs' \}/,
    'jobs.openTickets': /'jobs\.openCockpit', \{ filter: 'tickets' \}/,
    'jobs.prs.open': /'jobs\.cockpit\.select', arg\?\.repo && arg\.number \? \{ repo: arg\.repo, number: arg\.number \}/,
    'jobs.tickets.open': /'jobs\.cockpit\.select', arg\?\.key \? \{ key: arg\.key \}/,
    'jobs.prs.refresh': /'jobs\.openCockpit', \{ refresh: true \}/,
    'jobs.tickets.refresh': /'jobs\.openCockpit', \{ refresh: true \}/,
    'jobs.notifications.open': /'jobs\.openCockpit', \{ notifications: true \}/,
    'jobs.openInbox': /'jobs\.openCockpit', \{ tray: true \}/,
    'jobs.openBoard': /'jobs\.openCockpit', \{ filter: 'tickets' \}/,
    'jobs.openHome': /open\(\)/,
    'jobs.openPipeline': /open\(\)/,
  };
  const contributed = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const [id, lands] of Object.entries(opens)) {
    assert.ok(contributed.has(id), `${id} is contributed`);
    const h = handlerOf(id);
    assert.ok(h, `${id} is registered`);
    assert.match(h!, lands, `${id} lands in the cockpit`);
    assert.doesNotMatch(h!, /createWebviewPanel/, `${id} opens no panel of its own`);
  }
  // The two that only led to a screen with no equivalent are kept for old links and hidden from the palette.
  for (const id of ['jobs.openHome', 'jobs.openPipeline']) assert.ok(pkg.contributes.menus.commandPalette.some((m) => m.command === id && m.when === 'false'), `${id} is hidden from the palette`);
});

test('the cockpit understands what those commands send: a filter tab, a refresh, a tray, the whole view, an item by key or by PR', () => {
  const panel = fs.readFileSync(path.join(SRC, 'cockpit', 'panel.ts'), 'utf8');
  assert.match(panel, /filter\?: 'prs' \| 'tickets'/);
  assert.match(panel, /refresh\?: boolean/);
  assert.match(panel, /tray\?: boolean/);
  assert.match(panel, /notifications\?: boolean/);
  assert.match(panel, /if \(arg\?\.filter\) \{\s*filter = arg\.filter;/);
  assert.match(panel, /if \(arg\?\.refresh\) \{[^}]*prsRefresh\.trigger\('manual'\)[^}]*ticketsRefresh\.trigger\('manual'\)/);
  assert.match(panel, /if \(arg\?\.tray\) \{\s*trayOpen = true;/);
  assert.match(panel, /if \(arg\?\.notifications\) \{\s*whole = true;/);
  assert.match(panel, /itemFor\(\{ item: `\$\{arg\.repo\}#\$\{arg\.number\}` \}/, 'a PR of a collapsed ticket lands on the collapsed item');
  // And a toast button's own target is one of those commands, so it keeps working.
  const actions = fs.readFileSync(path.join(SRC, 'notify', 'actions.ts'), 'utf8');
  assert.match(actions, /CMD_PRS_OPEN = 'jobs\.prs\.open'/);
  assert.match(actions, /CMD_TICKETS_OPEN = 'jobs\.tickets\.open'/);
});

test('the entry points to the cockpit that are kept: its open command and the startup rule; no status bar item for the bell or the Inbox', () => {
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'jobs.openCockpit'));
  const notifyReg = fs.readFileSync(path.join(SRC, 'notify', 'register.ts'), 'utf8');
  assert.doesNotMatch(code(notifyReg), /createStatusBarItem/, 'no status bar bell');
  const inbox = fs.readFileSync(path.join(SRC, 'inbox', 'panel.ts'), 'utf8');
  assert.doesNotMatch(code(inbox), /createStatusBarItem/, 'no "N new" status bar item');
  const ext = fs.readFileSync(path.join(SRC, 'extension.ts'), 'utf8');
  assertWired(ext, ['openCockpitOnStartup', 'executeCommand', 'jobs.openCockpit']);
  assert.ok('jobs.cockpit.openOnStartup' in pkg.contributes.configuration.properties);
  assert.ok(!('jobs.home.openOnStartup' in pkg.contributes.configuration.properties), 'Home\'s switch became the cockpit\'s');
});

// "only one set: do not repeat agents from J.O.B.S". The agents ship with the extension (package.json `chatAgents`), so
// the wizard's offer to install copies of Dev and PO into ~/.copilot/agents (`jobs.installAgents`, wizard/installAgents*.ts) is removed, and J.O.B.S's
// own earlier copies are moved aside once on activation (chats/retireAgentCopies.ts).
test('what only Home did moved: the capability list is the command palette; the agents install is gone (one set of agents)', () => {
  assert.doesNotMatch(code(all), /jobs\.installAgents/);
  assert.ok(!files.some((f) => f.endsWith(path.join('wizard', 'installAgentsVscode.ts'))));
  assert.ok(!pkg.contributes.commands.some((c) => c.command === 'jobs.installAgents'));
  assert.match(all, /retireOwnAgentCopies\(context\)/);
  const panel = fs.readFileSync(path.join(SRC, 'cockpit', 'panel.ts'), 'utf8');
  assert.match(panel, /data === 'commands'\) await vscode\.commands\.executeCommand\('workbench\.action\.quickOpen', '>J\.O\.B\.S: '\)/);
  for (const c of pkg.contributes.commands) assert.match(c.title, /^J\.O\.B\.S: /, `${c.command} is findable in the palette under J.O.B.S`);
});
