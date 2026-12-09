# J.O.B.S on a Mac (Apple Silicon)

J.O.B.S has never been run on a Mac. This page is the plan for the first run
and the places it is most likely to go wrong. Report what you saw either way.
There is no Intel Mac or Linux helper in this build.

## Install

In VS Code open Extensions, click the "..." menu at the top of the panel,
choose **Install from VSIX...** and pick `jobs-1.4.2.vsix`. Reload VS Code,
open any folder and run **J.O.B.S: Show Status** (Cmd+Shift+P).

## If the helper does not start (Gatekeeper)

The extension runs a small native program (`jobs-core`) that is not signed or
notarised. macOS may block an unsigned program. Symptoms: the status bar shows
J.O.B.S as degraded or stopped, the Pipeline view says "Unavailable", or a
dialog says the program "cannot be opened because the developer cannot be
verified" or that it was "killed". J.O.B.S never removes the quarantine flag
for you. None of the steps below have been tried on a real Mac; they are the
standard macOS remedies.

1. If a dialog appeared: System Settings, Privacy & Security, scroll down to
   the message about `jobs-core` and choose **Allow Anyway**, then reload
   VS Code (Cmd+Shift+P, "Developer: Reload Window").
2. Otherwise, in Terminal, remove the quarantine flag from the installed
   extension and reload VS Code:
   ```
   xattr -dr com.apple.quarantine ~/.vscode/extensions/*jobs-*
   ```
3. If the process is "killed" with no dialog (an unsigned program on Apple
   Silicon), sign it locally with an ad-hoc signature, then reload VS Code:
   ```
   codesign --force --sign - ~/.vscode/extensions/*jobs-*/bin/darwin-arm64/jobs-core
   ```
4. Still failing? Run the program directly and copy what it prints:
   ```
   ~/.vscode/extensions/*jobs-*/bin/darwin-arm64/jobs-core --help
   ```

Some company Macs forbid all of the above by policy. If so, that is the
answer to report; do not work around a managed-device restriction.

## What to report back

- Did J.O.B.S install and did **J.O.B.S: Show Status** run without error?
- Did the helper start? (The Pipeline view under the J.O.B.S activity-bar icon
  should say Idle, not Unavailable.)
- Which of the Gatekeeper steps above, if any, you needed.
- If anything failed: the exact error text and where it appeared (a VS Code
  notification, the Output panel for "J.O.B.S", Terminal). If J.O.B.S wrote a
  breakage report, forward that (see "Breakage reports").

Then run sections 1 to 3, 5 and 6 of the checklist on the Mac.
