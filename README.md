<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-hero-night.png"><img src="docs/readme/jobs-hero-day.png" width="100%" alt="J.O.B.S, Just One Built-In System. AI agents do the ticket. You make the decisions. A made-up question waits for an answer: Is this plan right? Approve, or send back."></picture>

J.O.B.S is a VS Code extension. It takes a ticket from plan to pull request, and by default asks before it pushes or posts anything.

[**Download**](https://github.com/FilipeMLSilva/J.O.B.S/releases/latest) · [Get started](#get-started) · [Technical details](docs/TECHNICAL.md)

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-run-night.gif"><img src="docs/readme/jobs-run-day.gif" width="100%" alt="J.O.B.S in a real VS Code window, with a made-up ticket. The plan waits for approval, the change is built and tested, the result waits for approval, and so does the pull request."></picture>

<p align="center"><sub>The real window with a made-up ticket.</sub></p>

## How it works

<picture><source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/readme/jobs-how-phone-night.png"><source media="(max-width: 600px)" srcset="docs/readme/jobs-how-phone-day.png"><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-how-night.png"><img src="docs/readme/jobs-how-day.png" width="100%" alt="Four steps. Plan: reads the ticket and your code, then writes a plan, and you approve the plan. Build: writes the code and its tests, in a branch of its own. Check: reviews its own work and runs your tests, and you approve the result. Deliver: updates the docs, commits and opens the pull request, and you approve each one."></picture>

## What you can do with it

| You want to | J.O.B.S |
|---|---|
| Take a ticket to a pull request | [Plans, builds, tests and reviews it. You approve each step.](#take-a-ticket-to-a-pull-request) |
| Turn an idea into a ready ticket | [Drafts it, finds what is missing, and creates it in Jira when you say so.](#turn-an-idea-into-a-ready-ticket) |
| Let the work run and keep the decisions | [Flow mode moves your ready tickets by itself and stops only when it needs you.](#let-the-work-run-and-keep-the-decisions) |
| Follow several boards and repositories | [Add them once. They share one screen.](#follow-several-boards-and-repositories) |
| Work your own way | [Choose the model, the checks and the questions of each step.](#work-your-own-way) |
| Use an agent that knows your repository | [Writes one from your own code and docs.](#use-an-agent-that-knows-your-repository) |

### Take a ticket to a pull request

The film above is **Dev mode**. Send a step back with your words, run several tickets at once, each in its own branch and folder, or stop everything with one button.

### Turn an idea into a ready ticket

**PO mode** is for product owners. Describe the idea, and J.O.B.S drafts the ticket, asks about the gaps and looks for duplicates. Nothing reaches Jira before you confirm.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-po-night.gif"><img src="docs/readme/jobs-po-day.gif" width="100%" alt="PO mode with made-up data. An idea becomes a draft, J.O.B.S suggests what is missing, and the ticket is created after a confirmation."></picture>

### Let the work run and keep the decisions

**Flow mode** opens once you have switched on all eight autonomy switches. It takes your ready tickets one after another and brings each one to a pull request. It stops for you in four cases: something that cannot be undone or that only you know, an access that is missing, three tries that failed, and the merge. The merge is always your click.

What it does is drawn as flows. **Development**, **Review**, **Address comments** and **Refinement** come with it: their steps are locked, and you choose the agent and the model of each one. Copy one, or start from nothing, when you want it done differently. Two examples:

- A ticket with `[SPIKE]` in its title is researched, planned and developed, and you are told.
- A low priority ticket that nobody has is assigned to you, moved to In Progress and developed.

When a reviewer comments on your pull request, each comment is weighed against the code first. It gets a change when it holds up, and an answer with the reason when it does not.

Press **Try it** to see what a flow would do before you switch it on, or describe the change to **J.O.B.S Flow** in the chat and keep what it draws. Every request waits its turn, so a busy day slows the work down and does not break it. Flows go on while the PC is on, also with VS Code closed if you want that.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-flow-night.gif"><img src="docs/readme/jobs-flow-day.gif" width="100%" alt="Flow mode with made-up tickets. Ready tickets run by themselves, one waits for an answer and a pull request waits for the merge click. Then the list of flows, one flow drawn as blocks, and a change J.O.B.S Flow proposes."></picture>

### Follow several boards and repositories

Give J.O.B.S the links of each project: its Jira board, its GitHub repositories, its Confluence space. They can live on different servers. Each ticket then goes to its own project by its key, and everything that needs you is in one list.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-boards-night.gif"><img src="docs/readme/jobs-boards-day.gif" width="100%" alt="Six made-up boards on one screen, then one of them open with its tickets by stage, a ticket's menu, and the list of what needs you from every board."></picture>

### Work your own way

Pick the model of each step, the commands your tests and linter use, which questions J.O.B.S may answer by itself, and a monthly budget if you want one. Settings are searchable and each says what it changes.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-settings-night.gif"><img src="docs/readme/jobs-settings-day.gif" width="100%" alt="The Settings page with made-up values, a search, and the eight autonomy switches. Turning the first one on asks for a confirmation."></picture>

### Use an agent that knows your repository

Press **New agent** and pick a repository. A chat studies its docs, its stack and its tests, drafts a Copilot agent for it, and writes the file when you confirm. An existing file is never overwritten. Then give that agent any step of the pipeline.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-agents-night.gif"><img src="docs/readme/jobs-agents-day.gif" width="100%" alt="The Agents page with made-up repositories. New agent asks which repository it is for, the agent's file opens in the editor, and the agent is chosen for the Development step."></picture>

## Get started

1. Download the `.vsix` file from [Releases](https://github.com/FilipeMLSilva/J.O.B.S/releases/latest).
2. In VS Code, open Extensions, then the **…** menu, and choose **Install from VSIX**.
3. Open your project and run **J.O.B.S: Open Setup Wizard**. It connects GitHub Copilot, GitHub and Jira.

It runs on Windows and on Apple silicon Macs.

## Under the hood

Written in TypeScript and Rust, with more than 7,000 automated tests. The full story, from the agents to the safety rules, is in the [technical details](docs/TECHNICAL.md).

[Setup](extension/media/docs/SETUP.md) · [Known limitations](extension/media/docs/KNOWN-LIMITATIONS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · MIT licence, see [LICENSE](LICENSE) and [NOTICE](NOTICE)

<p align="center"><sub>Engineered by Filipe, built by V.I.S.I.O.N.</sub></p>
