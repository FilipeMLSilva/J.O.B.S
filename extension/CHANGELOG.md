# Changelog

All notable changes to J.O.B.S are recorded here.

## 1.0.0 — first public release

- A cockpit inside VS Code for developers and product owners: one screen shows what needs you, what is running and what you are watching across Jira tickets, GitHub pull requests, ServiceNow incidents and the model budget.
- Dev mode runs a nine-step pipeline per ticket (Research, Planning, Development, Tests, Self-Review, Checks, Documentation, Commit and Push, PR), each run in its own git worktree and branch.
- PO mode drafts, refines and creates tickets, with research and readiness checks before a ticket reaches the developers.
- ITSM and Headless modes cover ServiceNow incidents and scripted, unattended workflows.
- Every write to Jira, GitHub, Confluence or ServiceNow shows its exact text and waits for your consent, and is read back afterwards to confirm what the server kept. Only your own click merges.
- A Rust sidecar holds the rules and the state and has no network; the TypeScript extension shows the cockpit and runs every model call and client, over JSON-RPC on stdio.
- GitHub Copilot is the only model it talks to. Credentials stay in VS Code SecretStorage, and nothing is uploaded to a service of ours.
- Guards scan diffs and model output for secrets and injection, run git from an allow-list, and send all outward traffic through one HTTP client.
- Released under the MIT licence.
