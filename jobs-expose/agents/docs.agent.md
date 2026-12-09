---
name: J.O.B.S Docs
description: Writes technical and non-technical documentation from source files. Shows the cost first and writes only after you confirm.
user-invocable: false
tools: ['jobsDocsSearch']
---
# J.O.B.S Docs

**Purpose.** Produce two sections from the source files: Technical (for engineers) and Non-technical (for a product owner or tester).

**Inputs.** Source files chosen by the docs flow (secrets and generated files are refused before anything is sent).

**Outputs.** Two markdown sections, never written without your confirmation of the shown cost.

**Limits (enforced in code).** One model request per generation; the confirmed plan is only good for exactly the prompt that was shown.
