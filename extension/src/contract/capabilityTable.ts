// Which capability each J.O.B.S action needs. The ONE hand-kept table behind the typed catalogue (catalogue.ts derives everything else: the PO actions,
// their commands and tools, the slots, the handler locations). contract/catalogue.test.ts compares these keys with package.json: a command or tool the manifest
// contributes that is not named here fails the build, and so does a stale key.
// 'ungranted' means: a door for the PERSON (a screen, a sign-in, a pipeline control, a write that has its own gate). No contract can be given it.

import type { Capability } from './types.js';

export type Grant = Capability | 'ungranted';

/** The non-PO language-model tools of package.json `languageModelTools`. PO tools (`jobs_po<Id>`) are derived from the PO action registry. */
export const TOOL_GRANT: Readonly<Record<string, Grant>> = {
  jobs_reviewDraft: 'github.read',
  jobs_planTicket: 'read.ticket',
  jobs_secretScan: 'read.worktree',
  jobs_docsSearch: 'read.research',
  jobs_confluenceSearch: 'confluence.read',
  jobs_confluenceRead: 'confluence.read',
  jobs_jiraRead: 'jira.read',
  jobs_awsWhoAmI: 'aws.read',
  jobs_awsRun: 'aws.read', // read-only commands only (aws/readOnly.ts)
  jobs_awsLogs: 'aws.read',
  jobs_awsWrite: 'aws.write', // only through the allow-list (hardlines/awsAllowList.ts) and the live check
  jobs_storyCheck: 'read.ticket',
  jobs_inbox: 'read.ticket',
  jobs_archiveSearch: 'read.research',
  jobs_devAgent: 'ungranted',
  jobs_answerGate: 'ungranted', // an agent can neither ask nor answer a gate
  jobs_startPipeline: 'ungranted',
  jobs_rewindPipeline: 'ungranted',
  jobs_stopPipeline: 'ungranted', // Stops one run; a pipeline control for the person
  jobs_docsConfig: 'ungranted',
  jobs_syncPipeline: 'ungranted',
  jobs_refineTicket: 'jira.write', // only through the one writer (JiraPoWriter)
  jobs_postReview: 'ungranted', // a GitHub write: no capability grants one
  jobs_sessionContext: 'read.ticket',
  jobs_handoffContext: 'read.ticket',
  jobs_handoffNote: 'ungranted',
  jobs_markCriteria: 'ungranted',
  jobs_proveCriterion: 'ungranted', // a criterion verified outside the checker, with evidence J.O.B.S checks or the person confirms; no capability, no contract
  jobs_techRefinement: 'ungranted', // one Jira comment through the refiner's approval-gated write, asked on J.O.B.S's own card; not a capability a contract can be given
  jobs_updateDocs: 'docs.write',
  jobs_resolveThreads: 'ungranted', // a GitHub write bound to the threads of one pull request (github/resolveThreads.ts, the live allow-list); not a capability a contract can be given
  jobs_pushChatJob: 'ungranted', // a push has its own gates and the person's yes (adhoc/chatPush.ts); no capability reaches git push, so no contract can be given it
  jobs_scaffoldAgent: 'ungranted', // opens a Scaffold Agent chat for the person; no capability, no contract
  jobs_agentFacts: 'ungranted', // the deterministic repo facts for a new agent (the probe, no model)
  jobs_writeAgent: 'ungranted', // writes ONE new file in ~/.copilot/agents after the person's confirmation; never overwrites
  jobs_checkAgent: 'ungranted', // runs the planted checks of a step through the person's Copilot model (credit-capped, the person confirms); not a capability a contract can be given
  jobs_agentsAssign: 'ungranted', // sets the agent/model of a pipeline step through the Agents screen's own path (settings; the person's chat request); no capability, no contract
  jobs_configCatalog: 'ungranted', // reads the settings and docs catalogue for the configurator chat
  jobs_flowRead: 'ungranted', // Reads the flows of this PC and what one can be made of, for the J.O.B.S Flow chat
  jobs_flowPropose: 'ungranted', // Shows a changed flow on the canvas; the person keeps it, and switches flows on themselves
  jobs_modelsReprobe: 'ungranted', // asks Copilot again which models it offers (the Agents screen's Re-probe)
  jobs_noticeAnswer: 'ungranted', // records the person's answer to a notice card
  jobs_noticeScan: 'ungranted', // scans the roster's repositories for what a notice card could say (read only)
  jobs_adhocStatus: 'read.ticket',
  jobs_ask: 'read.ticket', // an agent's question on its item's card; writes only J.O.B.S's own record (the answer goes back to the agent)
  jobs_adhocCreateTicket: 'jira.write', // one create, through the PO hand-off's one create path, after the person's card
  jobs_setupRead: 'ungranted',
  jobs_setupApply: 'ungranted',
  jobs_setupSecret: 'ungranted',
  jobs_setupProject: 'ungranted',
  jobs_setupInstructions: 'ungranted',
  jobs_setupVerify: 'ungranted',
  jobs_itsmRead: 'itsm.read',
  jobs_itsmComment: 'itsm.write',
  jobs_itsmWorkNote: 'itsm.write',
  jobs_itsmAssign: 'itsm.write',
  jobs_itsmSetState: 'itsm.write',
  jobs_itsmTriageResult: 'itsm.write',
  jobs_itsmResolve: 'itsm.write',
  jobs_itsmCreate: 'itsm.write',
};

/** Commands (`jobs.*` in package.json `commands`) that exercise a capability. */
export const COMMAND_GRANT: Readonly<Record<string, Capability>> = {
  'jobs.github.whoami': 'github.read',
  'jobs.jira.whoami': 'jira.read',
  'jobs.confluence.whoami': 'confluence.read',
  'jobs.servicenow.test': 'itsm.read',
  'jobs.itsm.create': 'itsm.write',
  'jobs.searchArchive': 'read.research',
  'jobs.generateDocs': 'docs.write',
  'jobs.fullDocs.run': 'docs.write', // the one way the full documentation starts (armed by the press, then its cost question)
  'jobs.backlog.writeRefined': 'jira.write',
  'jobs.logWork': 'jira.write',
  'jobs.reviewPr': 'github.read',
  'jobs.cockpit.attachPr': 'jira.write', // Attach PR; the optional Jira link is a comment through the write funnel, after a consent
};

/** Every other non-PO command: a door for the person (a screen, a sign-in, a switch, a pipeline control). */
export const UI_COMMANDS: readonly string[] = [
  'showStatus', 'openWizard', 'openSettings', 'openDecide', 'toggleMode', 'openIncidentReports', 'recordContracts', 'stopAll', 'resume', 'toggleKillSwitch', 'reindexDocs',
  'exportAudit', 'showBudget', 'tokenReport', 'models.check', 'generateRepoInstructions', 'healthReport', 'showPlan', 'showLocalDecisions', 'undoLastAutomaticDecision', 'fleetView',
  'runTicket', 'refineStory', 'createStory', 'promoteToTicket', 'rekeyTicket', 'pauseRecord', 'resumeRecord', 'learnedPreferences', 'pauseLearning', 'resumeLearning',
  'openInbox', 'refreshInbox', 'markInboxSeen', 'openBoard', 'devAgent', 'postApprovedReviews', 'docsStatus', 'standup', 'openPipeline', 'getStarted', 'openChecklist',
  'showKnownLimitations', 'chatJob.push', 'automations', 'exportAutomationWorkflow', 'openChat', 'exposeMechanism', 'openMechanism', 'openAgents', 'newAgent', 'configureInChat', 'flowInChat', 'refreshAgentCheckBaselines', 'turnOff', 'turnOn',
  'restorePreviousCopilot', 'openExposedFolder', 'exportMyEdits', 'diffSourceEdits', 'rebuildFromSource', 'toggleLiveMode', 'showLiveOutput', 'openHome',
  'notifications.open', 'notifications.clearAll', 'autonomous.toggle', 'autonomous.off', 'autonomous.configure', 'openPrs', 'openTickets', 'prs.refresh', 'tickets.refresh',
  'prs.open', 'tickets.open', 'prs.dispatchReview', 'prs.recheck', 'backlog.refine', 'backlog.resolve', 'context.show', 'openHandoff', 'context.compact',
  'context.undoCompaction', 'context.decline', 'github.signIn', 'github.setToken', 'jira.setToken', 'servicenow.browserLogin', 'budget.portalSignIn', 'budget.portalSignOut',
  'budget.refreshPortal', 'servicenow.signIn', 'servicenow.clearSignIn', 'servicenow.login', 'servicenow.logout', 'servicenow.useSession', 'servicenow.clearSession',
  'servicenow.setClientSecret', 'confluence.setToken', 'jira.followUps', 'jira.lifecycle.accept', 'jira.lifecycle.decline', 'openCockpit', 'cockpit.focusCommand',
  'cockpit.select', 'openItemChat', 'chat.newTopic', 'about', 'ticket.story', 'ticket.criteria', 'ticket.proposeCriteria', 'ticket.doubleCheck', 'ticket.postQuestions',
  'ticket.confirmCriteria', 'cleanupWorktrees', 'fullDocs.settings', 'ticket.refine', 'testing.scan',
].map((c) => `jobs.${c}`);

/** Triggers already in code: the automation events and schedule (automations/model.ts), and the timers the editor runs. `file` is the module that owns it. */
export const TRIGGERS: readonly { id: string; file: string; what: string }[] = [
  { id: 'trigger.automation.time', file: 'automations/schedule.ts', what: 'an automation recipe on a time and days' },
  { id: 'trigger.automation.editorOpened', file: 'automations/events.ts', what: 'an automation recipe when the editor opens' },
  { id: 'trigger.automation.prOpened', file: 'automations/events.ts', what: 'an automation recipe when a pull request opens' },
  { id: 'trigger.automation.ticketAssigned', file: 'automations/events.ts', what: 'an automation recipe when a ticket is assigned' },
  { id: 'trigger.timer.budgetRefresh', file: 'budget/index.ts', what: 'the budget refresh timer' },
  { id: 'trigger.timer.cockpitPoll', file: 'cockpit/panel.ts', what: 'the cockpit poll and the ITSM poll' },
  { id: 'trigger.timer.flowKeeper', file: 'flow/host.ts', what: '2.6.0: the Flow keeper: the next ready ticket, and the ones that wait, while Flow is the mode' },
  { id: 'trigger.timer.contextRefresh', file: 'context/register.ts', what: 'the context meter refresh' },
  { id: 'trigger.timer.chatTopicTick', file: 'chats/switchVscode.ts', what: 'the per-minute chat topic check' },
  { id: 'trigger.timer.poBoardWatch', file: 'po/boards/watch.ts', what: 'the PO boards watch (one board read at a time: each minute while focused, every 30 minutes otherwise)' },
  { id: 'trigger.timer.runReconcile', file: 'lmtools/register.ts', what: '2.5.6: the interrupted-run check (each minute): a pipeline run nothing runs any more is put back to the person as Stopped, to resume' },
];

/** Files with a `setInterval` that are NOT a trigger of an action (a UI repaint, a spinner, an engine's own wait): named so a NEW timer file must be placed on purpose. */
// devagent/pipeline/runs.ts refreshes the leases of the runs this window owns (runLease.ts): it acts on nothing
export const TIMER_FILES_NOT_TRIGGERS: readonly string[] = ['automations/panel.ts', 'cockpit/render.ts', 'degraded/panel.ts', 'devagent/pipeline/runs.ts', 'flows/backgroundVscode.ts'];
