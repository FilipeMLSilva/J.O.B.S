# Breakage reports

Every failure writes a breakage report: a plain `report.md`, date and time in
the file name, with company information (hosts, URLs, emails, people, ticket
keys, repository and project names, ticket text, secrets) removed before the
file is written. J.O.B.S never sends it anywhere.

## Find it

Run **J.O.B.S: Open incident reports**. The folder is `incident-reports`,
inside the extension's VS Code storage. When a report is written, a message
appears with **Open** and **Reveal in Folder** buttons.

## Forward it to the maintainers

Attach the file to a message to the maintainers yourself. Read it first: it is meant to
be safe, but you are the last check. The fix is built in the lab and arrives as
a new `.vsix`; installing it keeps your settings, sign-ins and data.
