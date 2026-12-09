# Run the setup wizard

The wizard connects J.O.B.S to GitHub Copilot, GitHub and Jira, sets your
default mode and checks everything works. It asks before it writes anything,
and nothing is written if you say no.

It opens by itself the first time J.O.B.S starts. To open it again later, use
any of these:

- the **Setup & settings** button in the J.O.B.S sidebar (activity-bar icon)
- **J.O.B.S: Open Setup Wizard** from the command palette

## ServiceNow

ITSM is part of setup: the wizard and the Setup agent ask for the ServiceNow instance unless you say you do not use ServiceNow ITSM (turn off **ITSM: I use ServiceNow ITSM**, `jobs.itsm.enabled`, and the ITSM step and section disappear).

J.O.B.S can read and update ServiceNow ITSM records (incidents, requested items, changes, problems) through the instance's REST Table API.

**The simplest way, no OAuth client needed: sign in once in a browser window.** Set **ServiceNow address** (`jobs.servicenow.url`), then
run **J.O.B.S: Sign in to ServiceNow (browser)** (`jobs servicenow login --browser` in a terminal). A Chrome (or Edge) window opens with
J.O.B.S's own profile, never your everyday one; sign in there as usual. J.O.B.S takes the session (its cookies and token), closes the
window, and from then on every request runs in the background. When the session expires, J.O.B.S renews it in a hidden window while your
company sign-in still holds, and opens the window for you when it does not (`jobs.servicenow.browserLogin`: `silent-then-window`,
`window`, `ask` or `off`). The browser is driven over a pipe, not a network port. Requests are made as you, with your permissions.

With an OAuth client id from your ServiceNow team, J.O.B.S can also sign in:

- **As yourself**, through the browser and your company sign-in (like `aws sso login`): **J.O.B.S: Log in to ServiceNow**, or
  `jobs servicenow login` in a terminal. Needs the client's registered redirect address in **ServiceNow login: redirect address**. The browser
  ends on that address after you sign in (the page may not load); paste its address back. Your token is refreshed by itself while it can be.
- **As the client** (a service account): store the client secret with **J.O.B.S: Set ServiceNow client secret**.

1. In Settings, under Connections, set **ServiceNow address** (`jobs.servicenow.url`), and for OAuth **ServiceNow OAuth client id**, plus
   **Your ServiceNow user name**. Set the token address and scope only if your client is registered with your company's identity provider.
2. Sign in through the browser window, log in as yourself, or store the client secret. Secrets, tokens and sessions go to VS Code's
   SecretStorage, never to settings or a file.
3. Run **J.O.B.S: Test the ServiceNow connection**.

From a terminal, `jobs servicenow` (or `jobs snow`) does the same as `jobs jira` does for Jira: `login [--browser]`, `logout`, `session`,
`test`, `search`, `view`, `mine`, `states`, and the writes `comment`, `work-note`, `assign`, `state` and `resolve`. A terminal keeps your
login and session in `~/.cache/jobs/` (only you can read them) and reads a client secret from `JOBS_SERVICENOW_CLIENT_SECRET`.
Every text J.O.B.S writes ends with "Written by J.O.B.S — run …". ServiceNow records the change as you when you signed in as yourself
(browser window or login), and as the OAuth client's service account otherwise.
