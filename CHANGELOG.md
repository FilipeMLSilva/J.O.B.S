# Changelog

All notable changes to J.O.B.S are recorded here. Versions follow Major.Minor.Patch.

## 2.5.7 — 2026-12-11

The public repository now carries J.O.B.S's own version number. The first public release was tagged 1.0.0 in its files; it was the 2.5 line, and 2.5.7 continues from there.

### Fixed
- Upgrading from an install under the previous publisher id: the hand-over of your data now runs before anything writes into the new storage folder. Previously, the start-up timing record created the folder first, so the hand-over treated the new storage as already in use and copied nothing. Your data is copied over again (never moved) and you get one message saying so.
- A notice raised while the extension was starting could stop activation with "Cannot access 'refresh' before initialization". It now goes to the notification bell like any other notice.

### Guards
- The secret detector recognises more credential shapes: `sk-` keys with hyphens, any PEM private key, JWTs, Azure and Google Cloud keys, and credentials assigned in code.
- The credential-assignment rule fires only on values that look like secrets, so ordinary settings and test fixtures are no longer reported.

### Improved
- Documentation indexing understands Zig `pub fn`, PowerShell Verb-Noun functions and OCaml module types.
- rlcd chooses its threshold on a calibration split and confirms it once on a separate evaluation split.

### Testing
- The real-window end-to-end suites run on CI runners and pass. The command-palette helper checks that the open box is the palette and holds the typed text before it picks a row, so a quick pick raised by another command can no longer take its place. Checks read a message where the product puts it (a toast, or the bell while VS Code notifications are off), and several checks assert the current behaviour.

### Documentation
- README: the J.O.B.S mark, pipeline cards for Dev and PO, icons and a social preview image.

## 1.0.0 — 2026-12-09 — first public release

- A cockpit inside VS Code for developers and product owners: one screen shows what needs you, what is running and what you are watching across Jira tickets, GitHub pull requests, ServiceNow incidents and the model budget.
- Dev mode runs a nine-step pipeline per ticket (Research, Planning, Development, Tests, Self-Review, Checks, Documentation, Commit and Push, PR), each run in its own git worktree and branch.
- PO mode drafts, refines and creates tickets, with research and readiness checks before a ticket reaches the developers.
- ITSM and Headless modes cover ServiceNow incidents and scripted, unattended workflows.
- Every write to Jira, GitHub, Confluence or ServiceNow shows its exact text and waits for your consent, and is read back afterwards to confirm what the server kept. Only your own click merges.
- A Rust sidecar holds the rules and the state and has no network; the TypeScript extension shows the cockpit and runs every model call and client, over JSON-RPC on stdio.
- GitHub Copilot is the only model it talks to. Credentials stay in VS Code SecretStorage, and nothing is uploaded to a service of ours.
- Guards scan diffs and model output for secrets and injection, run git from an allow-list, and send all outward traffic through one HTTP client.
- Released under the MIT licence.

## Earlier releases

These were released before the public repository existed. The public repository starts from the 2.5 line.

- 2.5.6 — 2026-12-07: question cards in the cockpit, the four-stage PO lifecycle, background dispatch, Jira rate-limit gates and the run journal (includes 2.5.5).
- 2.5.4 — 2026-11-29: Local Improvements. Several Jira, GitHub and Confluence instances at once; bulk actions in Dev (includes 2.5.2).
- 2.5.1 — 2026-11-24: the Agents screen, Progress tabs and agent checks (includes 2.5.0, Agent Update).
- 2.4.3 — 2026-11-17: live actions checked before they run, one in-depth review, the team behind two agents.
- 2.4.2 — 2026-11-17 and 2.4.1 — 2026-11-16: patches.
- 2.4.0 — 2026-11-16: ITSM in the cockpit, and the budget.
- 2.3.0 — 2026-11-04: PO mode, stories from nothing to Ready to develop.
- 2.2.2 — 2026-10-28: two field patches.
- 2.2.0 — 2026-10-26: notifications in the cockpit.
- 2.1.0 — 2026-10-26: every menu matches the cockpit.
- 2.0.1 — 2026-10-26: a field patch.
- 2.0.0 — 2026-10-22: one screen, Just One Built-in System.
- 1.5.0: the agent roster, a master chat that remembers, a budget in credits.
- 1.4.0 to 1.4.2: the Jira-to-PR visualizer, live Expose, one run per ticket.
- 1.3.0: push and pull request, with your approval.
- 1.2.0: a local developer that commits, and a calmer inbox.
- 1.1.0 and 1.1.1: recorded contracts, safer prompts, two windows with one helper.
- 1.0.0 and 0.1.0: the first major version, and the walking skeleton before it.
