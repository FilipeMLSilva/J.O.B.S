<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/hero-dark-71f4d99a.svg"><img src="docs/readme/hero-light-0ade55cd.svg" width="100%" alt="J.O.B.S. The nine steps of the Dev pipeline as groups of cyan dots on a grid: Research, Planning, Development, Tests, Self-Review, Checks, Documentation, Commit and Push, PR. A low orange line touches down at the end of each step a person answers. The J.O.B.S mark: three rings of cyan dots round one orange dot."></picture>

**Version 1.0.0.** J.O.B.S is a cockpit inside VS Code for Devs and POs. It is built so that a bug or a bad model answer cannot quietly change your trackers or your repositories: every outward step waits for you.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/what-dark-f324a601.svg"><img src="docs/readme/what-light-a81dec5f.svg" width="100%" alt="What it is. A cockpit inside VS Code. One screen shows what needs you, what is running and what you are watching: Jira tickets, GitHub pull requests, ServiceNow incidents and the budget that pays for the model calls. Dev mode, PO mode, ITSM and Headless."></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/how-dark-b0604d5c.svg"><img src="docs/readme/how-light-9b1f7bd0.svg" width="100%" alt="How it works. A Rust sidecar holds the rules and the state and has no network. The TypeScript extension shows the cockpit and runs every model call and client. They talk over JSON-RPC on stdio. GitHub Copilot is the only model it talks to."></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/pipeline-dark-81209177.svg"><img src="docs/readme/pipeline-light-4f3e0466.svg" width="100%" alt="The Dev pipeline. Nine steps: Research, Planning, Development, Tests, Self-Review, Checks, Documentation, Commit and Push, PR. Planning, Checks, Documentation, Commit and Push and PR ask a person; the others run on their own. Every run has its own git worktree and branch."></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/po-dark-41e75963.svg"><img src="docs/readme/po-light-0c77c409.svg" width="100%" alt="The PO pipeline. Nine steps: Draft, Refine, Edge cases, Criteria, Research, Definition of Ready, Refine by Devs, Backlog ready, Board. Refine ends with your consent and Criteria are confirmed by you. The PO takes an idea to a ticket that is Ready for Dev. Where Dev and PO meet: Backlog ready feeds the Dev Ready group. Refine by Devs feeds Needs refinement; the technical refinement is posted to the ticket and the label removed. Dev plan follow-ups become local PO drafts. The PR step moves the ticket to In Review on the PO board."></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/safety-dark-c87c1a19.svg"><img src="docs/readme/safety-light-86373fd8.svg" width="100%" alt="Safety model. Consent first: Every write to Jira, GitHub, Confluence or ServiceNow shows its exact text and waits for you. Verified writes: After a write, J.O.B.S reads the record back and says which field the server ignored. Provenance: One funnel carries every Jira write, and a test fails if code bypasses it. Spend never goes outward: Cost and remaining budget are refused before anything is sent. Secret and injection guards: Diffs and model output are scanned; ticket text is fenced as data. Git from an allow-list: Commands run from an allow-list; worktrees are never removed by force. Only your own click merges. Credentials stay local: Held in SecretStorage, one token per host. Nothing is uploaded to a service of ours: there is none. One way out: A build-time lint fails the build if code reaches the network outside one HTTP client."></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/cockpit-dark-113db557.svg"><img src="docs/readme/cockpit-light-0ab7b5a7.svg" width="100%" alt="The cockpit. One screen: what needs you, what is running, what you are watching. A Rust sidecar holds the rules and state, the TypeScript extension shows it, and GitHub Copilot is the only model."></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/start-dark-ce21c0a5.svg"><img src="docs/readme/start-light-d5457e02.svg" width="100%" alt="Get started in three steps. 1. Download: Take jobs-&amp;lt;version&amp;gt;.vsix from Releases and check it against its .sha256. 2. Install: In VS Code: Extensions, the ... menu, Install from VSIX. Then reload. 3. Open: Open a folder and run J.O.B.S: Show Status. The wizard asks before it writes anything."></picture>

[Technical details](docs/TECHNICAL.md) · [Extension details](extension/README.md) · [Setup](extension/media/docs/SETUP.md) · [Known limitations](extension/media/docs/KNOWN-LIMITATIONS.md) · [Testing](TESTING.md) · [Security](SECURITY.md)

## Licence

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Security reports:
[SECURITY.md](SECURITY.md). Changes are accepted by pull request only; see [CONTRIBUTING.md](CONTRIBUTING.md).

<p align="center"><sub>Engineered by Filipe, built by V.I.S.I.O.N.</sub></p>
