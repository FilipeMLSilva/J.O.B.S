<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-hero-night.png"><img src="docs/readme/jobs-hero-day.png" width="100%" alt="J.O.B.S, Just One Built-In System. AI agents do the ticket. You make the decisions. A made-up question waits for an answer: Is this plan right? Approve, or send back."></picture>

J.O.B.S is a VS Code extension. It takes a ticket from plan to pull request, and by default asks before it pushes or posts anything.

[**Download**](https://github.com/FilipeMLSilva/J.O.B.S/releases/latest) · [Get started](#get-started) · [Technical details](docs/TECHNICAL.md)

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-run-night.gif"><img src="docs/readme/jobs-run-day.gif" width="100%" alt="J.O.B.S in a real VS Code window, with a made-up ticket. The plan waits for approval, the change is built and tested, the result waits for approval, and so does the pull request."></picture>

<p align="center"><sub>The real window with a made-up ticket.</sub></p>

## How it works

<picture><source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/readme/jobs-how-phone-night.png"><source media="(max-width: 600px)" srcset="docs/readme/jobs-how-phone-day.png"><source media="(prefers-color-scheme: dark)" srcset="docs/readme/jobs-how-night.png"><img src="docs/readme/jobs-how-day.png" width="100%" alt="Four steps. Plan: reads the ticket and your code, then writes a plan, and you approve the plan. Build: writes the code and its tests, in a branch of its own. Check: reviews its own work and runs your tests, and you approve the result. Deliver: updates the docs, commits and opens the pull request, and you approve each one."></picture>

- **Change your mind.** Send a step back with your words, or stop everything with one button.
- **Run several tickets.** Each one gets its own branch and folder.
- **Start from an idea.** Product owners use it to turn an idea into a ready ticket.
- **Decide the merge.** It only happens when you click.

## Get started

1. Download the `.vsix` file from [Releases](https://github.com/FilipeMLSilva/J.O.B.S/releases/latest).
2. In VS Code, open Extensions, then the **…** menu, and choose **Install from VSIX**.
3. Open your project and run **J.O.B.S: Open Setup Wizard**. It connects GitHub Copilot, GitHub and Jira.

It runs on Windows and on Apple silicon Macs.

## Under the hood

Written in TypeScript and Rust, with more than 7,000 automated tests. The full story, from the agents to the safety rules, is in the [technical details](docs/TECHNICAL.md).

[Setup](extension/media/docs/SETUP.md) · [Known limitations](extension/media/docs/KNOWN-LIMITATIONS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · MIT licence, see [LICENSE](LICENSE) and [NOTICE](NOTICE)

<p align="center"><sub>Engineered by Filipe, built by V.I.S.I.O.N.</sub></p>
