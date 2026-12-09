// Fake wizard state for the tests and the UI harness: a fresh machine, a partly
// set up one, a finished one, and one with a failing check. `vscode`-free.

import { DEFAULT_DRAFTS, buildWizardView, type WizardSnapshot, type WizardView } from './wizardModel.js';
import { STEP_IDS, type ProofResult, type ScanFinding } from './types.js';

const paths = {
  mcpConfig: 'C:/Users/you/AppData/Roaming/Code/User/globalStorage/jobs/mcp.json',
  modeSettings: 'C:/Users/you/AppData/Roaming/Code/User/globalStorage/jobs/mode.json',
  memorySettings: 'C:/Users/you/AppData/Roaming/Code/User/globalStorage/jobs/memory.json',
};

const scan = (ok: boolean): ScanFinding[] => [
  { id: 'copilot-chat', label: 'Copilot Chat', ok, detail: ok ? 'signed in' : 'not found \u2014 install the GitHub Copilot Chat extension', adopted: ok },
  { id: 'gh', label: 'GitHub CLI (gh)', ok, detail: ok ? 'gh version 2.62.0' : 'not found \u2014 install the gh CLI and run `gh auth login`', adopted: ok },
  { id: 'mcp-config', label: 'Old Jira & Confluence connector', ok: true, detail: 'none \u00b7 not needed, J.O.B.S talks to Jira and Confluence itself (no uv)', adopted: false },
  { id: 'instructions', label: 'JOBS global instructions', ok: false, detail: 'none yet \u00b7 created in the Global instructions step', adopted: false },
];

const proof = (stepId: ProofResult['stepId'], proofId: string, label: string, ok: boolean, detail: string): ProofResult => ({ stepId, proofId, label, ok, detail });

const okProofs: ProofResult[] = [
  proof('copilot', 'copilot-test-request', 'Copilot', true, 'reply in 0.8 s'),
  proof('globalInstructions', 'instructions-loaded', 'Global instructions', true, 'loaded'),
  proof('github', 'github', 'GitHub', true, 'orders-api \u2713'),
  proof('jira', 'jira-list-projects', 'Jira', true, 'ABC \u2713'),
  proof('confluence', 'confluence-list-spaces', 'Confluence', true, 'ENG \u2713'),
  proof('verify', 'health-audit', 'Health', true, 'all checks fine'),
];

const base = (): WizardSnapshot => ({
  currentIndex: 0,
  scan: [],
  proofs: [],
  skipped: [],
  finished: [],
  results: {},
  drafts: { ...DEFAULT_DRAFTS },
  errors: {},
  tokenSaved: false,
  confluenceTokenSaved: false,
  setupComplete: false,
  paths,
});

export type WizardFixtureName = 'fresh' | 'partial' | 'done' | 'failing' | 'g-scan' | 'g-probe' | 'g-handover' | 'g-verify' | 'g-hand';

/** The guided setup: a machine with two repos, GitHub signed in, no Jira address yet. */
const guidedScan = (): ScanFinding[] => [
  { id: 'repos', label: 'Repos', ok: true, detail: '2 folders: widget-api, widget-ui', adopted: true },
  { id: 'checks', label: 'Checks', ok: false, detail: 'eslint + vitest, npm test \u00b7 widget-docs has none', adopted: false },
  { id: 'gh', label: 'GitHub', ok: true, detail: 'github.com, signed in as alice-dev', adopted: true },
  { id: 'jira', label: 'Jira', ok: false, detail: 'no site URL yet', adopted: false },
];

const OVERVIEW = [
  'I found 2 repositories (widget-api and widget-ui).',
  'In widget-api: lint and test checks (eslint and unit), the agent will save them.',
  'GitHub host: github.com.',
  'No Jira address yet. The agent will ask you for it, one question at a time.',
  "Your Jira and Confluence access tokens are the only things you type yourself, in VS Code's own password box. They never go through the chat.",
  'Copilot lists 4 models: the agent will give each role (summaries, light, development, planning) the best one it finds.',
  'Autonomous mode stays off. Every setting the agent changes is shown to you for approval before it is saved.',
];

export function wizardFixture(name: WizardFixtureName): WizardSnapshot {
  const s = base();
  switch (name) {
    case 'fresh':
      return { ...s, scan: scan(false), finished: ['scan'], results: { scan: [{ tone: 'ok', text: '0 of 5 things are already set up on this machine and will be adopted.' }] } };
    case 'partial':
      return {
        ...s,
        currentIndex: STEP_IDS.indexOf('jira'),
        scan: scan(true),
        finished: ['scan'],
        proofs: okProofs.slice(0, 3),
        drafts: { ...s.drafts, jiraUrl: 'https://acme.atlassian.net', confluenceUrl: 'https://acme.atlassian.net/wiki', projectKey: 'ABC' },
        preview: {
          id: 'p1',
          step: 'jira',
          title: 'Save the Jira settings',
          where: 'VS Code user settings (jobs.jira.url, jobs.jira.projectKey)',
          rows: [
            { label: 'Jira address', value: 'https://acme.atlassian.net' },
            { label: 'Jira project', value: 'ABC (checked on connection, and the default Jira project)' },
            { label: 'Jira token', value: 'saved in VS Code secret storage' },
          ],
          note: "The token is never written to a file or a setting: it stays in VS Code secret storage, where J.O.B.S's Jira client reads it.",
          confirmLabel: 'Save the Jira settings',
        },
        results: { jira: [{ tone: 'info', text: 'Review the settings above. Nothing is saved until you press Save the Jira settings.' }] },
      };
    case 'done':
      return {
        ...s,
        currentIndex: STEP_IDS.indexOf('verify'),
        scan: scan(true),
        finished: ['scan', 'setup', 'mode', 'memory'],
        proofs: okProofs,
        tokenSaved: true,
        confluenceTokenSaved: false,
        setupComplete: true,
        verifyRows: okProofs.map((p) => ({ label: p.label, tone: 'pass' as const, detail: p.detail })),
        results: { verify: [{ tone: 'ok', text: 'Every check passed. Setup is complete.' }] },
      };
    case 'g-scan':
      return { ...s, guided: true, currentIndex: 0, scan: guidedScan(), results: {}, handover: { overview: [] } };
    case 'g-probe':
      return { ...s, guided: true, currentIndex: STEP_IDS.indexOf('copilot'), scan: guidedScan(), results: { copilot: [{ tone: 'fail', text: 'Sign in to GitHub Copilot in VS Code, then try again. Until then you can still set J.O.B.S up by hand.' }] }, proofs: [proof('copilot', 'copilot-test-request', 'Copilot', false, 'GitHub Copilot is not signed in')], handover: { overview: [] } };
    case 'g-handover':
      return { ...s, guided: true, currentIndex: STEP_IDS.indexOf('setup'), scan: guidedScan(), proofs: [proof('copilot', 'copilot-test-request', 'Copilot', true, 'reply in 0.8 s')], copilotModels: ['claude-haiku-5.5', 'claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-4.5'], handover: { overview: OVERVIEW } };
    case 'g-verify':
      return {
        ...s,
        guided: true,
        currentIndex: STEP_IDS.indexOf('verify'),
        scan: guidedScan(),
        proofs: [proof('copilot', 'copilot-test-request', 'Copilot', true, 'reply in 0.8 s')],
        copilotModels: ['claude-haiku-5.5', 'claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-4.5'],
        handover: { overview: OVERVIEW, chat: 'opened' },
        // Every step the agent runs through, each in the state real state gives it.
        agentSteps: [
          { id: 'globalInstructions', state: 'done', reason: 'Check passed: loaded by Copilot Chat', optional: false },
          { id: 'github', state: 'done', reason: 'Check passed: reachable with the stored sign-in', optional: false },
          { id: 'jira', state: 'needs', reason: 'Check failed: the token was rejected (401)', optional: false },
          { id: 'confluence', state: 'skipped', reason: 'You chose to skip it. You can set it up later in Settings.', optional: false },
          { id: 'itsm', state: 'skipped', reason: "You don't use ITSM.", optional: true },
          { id: 'budget', state: 'pending', reason: 'Not asked yet, or no portal address saved.', optional: true },
          { id: 'aws', state: 'skipped', reason: "You don't use AWS here.", optional: true },
          { id: 'po', state: 'pending', reason: 'No PO projects chosen yet.', optional: true },
          { id: 'mode', state: 'done', reason: 'The mode J.O.B.S opens in is saved.', optional: false },
          { id: 'memory', state: 'pending', reason: 'Not chosen yet: choose them here (Details), or keep the defaults (the agent saves either with key "memory").', optional: false },
        ],
        verifyRows: [
          { label: 'Health and the sidecar', tone: 'pass', detail: 'running, 40 ms' },
          { label: 'GitHub', tone: 'pass', detail: 'reachable with the stored sign-in' },
          { label: 'Jira', tone: 'fail', detail: 'https://acme.atlassian.net \u00b7 the token was rejected (401)', fixStep: 'jira' },
          { label: 'A model call by role', tone: 'pass', detail: 'dev, plan and light answered' },
          { label: 'Checks commands', tone: 'warn', detail: 'widget-api, widget-ui found \u00b7 widget-docs has none' },
        ],
        results: {},
      };
    case 'g-hand':
      return { ...s, guided: false, currentIndex: STEP_IDS.indexOf('github'), scan: scan(true), finished: ['scan'] };
    case 'failing':
      return {
        ...s,
        currentIndex: STEP_IDS.indexOf('verify'),
        scan: scan(true),
        finished: ['scan'],
        proofs: [...okProofs.slice(0, 2), proof('github', 'github', 'GitHub', false, 'not signed in \u2014 run: gh auth login')],
        skipped: ['jira', 'confluence'],
        verifyRows: [
          { label: 'Copilot', tone: 'pass', detail: 'reply in 0.8 s' },
          { label: 'Global instructions', tone: 'pass', detail: 'loaded' },
          { label: 'GitHub', tone: 'fail', detail: 'not signed in. run: gh auth login', fixStep: 'github' },
          { label: 'Jira', tone: 'warn', detail: 'Skipped. Not checked.', fixStep: 'jira' },
          { label: 'Confluence', tone: 'warn', detail: 'Skipped. Not checked.', fixStep: 'confluence' },
        ],
        results: { verify: [{ tone: 'fail', text: '1 check did not pass.', next: 'Open the step named on the failing row and fix it there.' }] },
      };
  }
}

export function wizardFixtureView(name: WizardFixtureName): WizardView {
  return buildWizardView(wizardFixture(name));
}
