# Working on J.O.B.S

For anyone, person or agent, changing this repository. The aim: small, cheap, finished changes.

**Loop**
1. Read only what the change needs: start at the file it is about, search for the names in it, open ranges and not whole files (many have over 1,000 lines).
2. Make the change with its test. A test checks what the code does (a value, a decision, a call), not how a sentence is worded.
3. From `extension/`: `npm run test:changed`. It runs only the tests the change can break and says why. Fix the cause of a failure, not the test.
4. When everything is finished, once: `npm run typecheck` and `npm test`. Never between steps.

**What costs most**
- Running the full suite while still editing. `test:changed` covers the loop.
- Letting a chat grow. One task, one chat; start a new one for the next task.
- A big model for a mechanical change. Planning, tests and Self-Review are worth the strongest model; the rest is not.

**Rules for the product**
- A block must catch a real problem. What could not be checked is *not verified*: say so, go on, and leave commit and push to the person.
- These always block: secrets, dangerous writes, protected branches, a forced push, and a failure the change itself causes.
- No limit that assumes how long someone else's tests take, and nothing required that the repository or the machine may not have.
- Windows, macOS and Linux: processes end differently, paths differ, files stay locked for a moment.

More: `README.md` (layout, build), `TESTING.md` (every kind of test and its command).
