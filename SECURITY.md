# Security policy

## Reporting a vulnerability

Please report security problems privately, using GitHub's "Report a
vulnerability" feature on this repository (Security tab). Do not open a public
issue. You will get an acknowledgement within a few days.

## Scope

J.O.B.S holds credentials for your trackers and can write to them, so the
things worth reporting are:

- a write to Jira, GitHub, Confluence or ServiceNow that happened without the
  consent card, or whose text differed from what the card showed;
- spend, budget or cost figures reaching a tracker, a pull request, a commit
  message or a ServiceNow record;
- a token, password, session or secret-shaped string written to a setting, a
  file, a log, a report or a message (credentials belong in VS Code
  SecretStorage only);
- a bypass of the secret scan, the injection guard or the no-network lint;
- a path that makes the sidecar or the extension execute text taken from a
  ticket, a comment or a model answer without a consent step;
- a leak of host names, user names, home-folder paths or ticket keys through the
  sanitised breakage reports.

## Handling your own data

Reports J.O.B.S writes when something breaks are sanitised, but a pattern-based
pass can miss what it was not built to recognise. Read a report before you send
it, and never attach credentials, session files or the contents of your
SecretStorage to an issue.
