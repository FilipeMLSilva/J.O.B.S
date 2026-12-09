Fixture repositories for the "I notice" tests (src/lmtools/noticeTools.test.ts). Each folder stands for one checkout; the roster name the test gives it is in the test.

- detox-app: a Detox mobile app (config file, no unit runner): one e2e card, and TypeScript "not recognised".
- playwright-web: a Playwright web app (config file): one e2e card.
- pytest-service: a Python service with pytest and an ADR folder: one unit card, a docs line in the profile.
- plain-library: depends on `playwright` (the library, no config, no suite): NO card. Has a tests/ folder that matches nothing: a "not recognised" line.
