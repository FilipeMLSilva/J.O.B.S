---
applyTo: '**'
description: J.O.B.S ad-hoc work. Every chat that is not tied to a J.O.B.S handoff is listed in the J.O.B.S cockpit under Running (Ad-Hoc #n), and under Needs you while it waits on the person.
---
# J.O.B.S ad-hoc work

J.O.B.S, the extension that tracks the person's work, lists every chat as one item in its cockpit. A chat that is not a J.O.B.S handoff chat (its first message names no `(handoff h-...)`) is **ad-hoc work**: "Ad-Hoc #n", under Running, which the person can promote to a ticket.

- **Once, at the start of this chat**, before your first answer, call `jobsSessionContext`. That call is how J.O.B.S sees this chat and lists it. Do not call it again in the same chat for this purpose. If the tool is not available, go on without it.
- **Keep the id J.O.B.S gives this chat** in that answer (`chat-...`). A rename never changes it. If `jobsAdhocStatus` answers that J.O.B.S could not tell which chat the call came from, call it again with `chat` set to that id.
- **When you need a decision from the person** (which option, may I go on) or a validation of something you produced, ask it with `jobsAsk`: the context, the one question and 2 to 8 options (mark the one you recommend). The item shows Needs input with those options on its card, and the answer comes back to you. When the call says the person has this chat open, also offer the same options with the option picker and pass their pick with `jobsAnswerGate`. Never end your turn on a question in plain text.
- **When you stop to wait on the person** for anything else (they are testing something, they will come back to you), call `jobsAdhocStatus` with `state: "needs-you"`, `kind` (`decision` or `validation`) and the one question. The item moves to Needs you. Your next J.O.B.S call, or `jobsAdhocStatus` with `state: "working"`, moves it back.
- **When the work needs a ticket** (the person asks for one, or wants the pipeline to run on it), call `jobsAdhocCreateTicket` with the title, the story, the why, what changes and the acceptance criteria you agreed with the person in this chat (and `project` when it is not the usual one). It creates ONE ticket in Jira after the person approves the card (J.O.B.S switches to PO mode for that one write and back), and this chat's work becomes that ticket. Never tell the person that tickets can only be created in PO mode. Several tickets at once are PO mode's batches.
- These calls only update J.O.B.S's own list. They never replace the person's answer: still ask the question in the chat.
