# How to Talk to Cronus — the house vocabulary

A reference for anyone steering Cronus and its harness properly.
Plain words only — no glyph decorations in messages, docs, or interface
copy.

---

## The one-line picture

Cronus is a desktop AI assistant with a main window (chat, cards, an
internal browser), a portal for phone access, an internal calendar and
scheduler, skills, and connected peers. It is built and tuned through
conversation with its operator.

---

## The trigger words (the control panel)

These are the words that move a build. Everything else is conversation.

- **BLUEPRINT** — the design-first gate. Say "blueprint" or "let's discuss
  it first" and NO code gets written. The design is walked together:
  reflect, decide, knobs, votes, park, open questions. The rule: *the plan
  is not permission.* A finished plan does not start a build.
- **GO** — the build start. Blueprint completes, the operator says "go,"
  the build begins. Until GO, the plan can change. After GO, changes get
  logged in the build log.
- **push it** — the ONLY phrase that pushes code to a remote. Commits
  happen freely during a build, but nothing leaves the machine until the
  operator says "push it." No exceptions, no automatic pushes.
- **battery** — the pre-determined verification test list. When a build
  plan is written, the battery tests are decided BEFORE any code exists.
  The agent runs the solo tests as it builds; the tests that need human
  eyes and hands always sit at the END. Every test gets a receipt.
- **receipts** — proof a thing actually happened: quoted real output, row
  counts, screenshots, verified values. Everything gets receipted, always,
  so performance can be evaluated over time and refined.

## The build disciplines

- **Ticket-as-pointer** — tickets stay tiny. Deep content (build plans,
  state docs, research) lives in reference docs the ticket points at,
  never inside the ticket itself.
- **Ticket-Sync Law** — subtask boxes get ticked with the verified step as
  it completes, not in a batch at the end.
- **Build order law** — core functions first, then the hardest
  complexity, then easy add-ons. Frills never jump the queue.
- **Estimates** in working-minutes with a named anchor (a past build this
  one resembles). At close, actual-vs-estimate gets logged in the plan.
- **The build log** records the work as it happens — every mid-build
  discovery, every flub, every fix. If the fix isn't written down, it has
  to be re-discovered.

## Skills, hooks, verbs, triggers

- **Skill** — a reference file that teaches the agent a domain. Skills are
  maintained at source and synced into the live set deliberately.
- **Hook / verb** — a named action the agent performs (open browser, show
  card, check status). Hooks are how new capabilities get introduced:
  blueprint what the hook does, build it, and the skill documents when
  and how to use it.
- **Trigger** — the phrase that makes the agent reach for a tool. Example:
  asking Cronus to "open" or "check" a web page fires the internal
  browser panel; asking it to "show" something in chat displays it as a
  card. If a trigger misfires, the fix is in the prompt or the skill —
  not in blaming the user.

## Internal behaviors worth knowing

- **Internal browser** — the browser button opens the built-in browser
  panel (tabs, split view, home button). Cronus drives its own tab only;
  it never touches the operator's real browser for research.
- **Cards** — the card kit: usage (monthly tokens plus a hover bar
  graph), GPU (with an in-card toggle for the motherboard graphics),
  weather (unit toggle in the card), calendar (upcoming and last events
  only; tap opens the month grid). Card settings enable/disable and
  drag-order them; order persists.
- **Show card** — when Cronus builds something (a page, a doc, a render),
  it displays the result in a persistent card in the chat, with a
  fullscreen button and a path to the folder the file lives in.
- **Calendar and scheduler** — events live in the schedules store; the
  scheduler fires them and receipts every fire. New events can be added
  by asking in chat.

## Lane prefixes (ticket numbering)

- **CRN-** — Cronus fork work. The fork's own history lives in CRN.
- **LEARN-** — learning lanes (understanding a tool or technique before
  building with it).
- **BUILD-** — product builds. **OPS-** — operations and infrastructure.
- **CONSULT-** — client work.

## Talking to Cronus, the short version

Ask plainly and Cronus picks the right tool: "check these stats on
xyz.com" it reads in its tab; "open it" it opens the browser panel;
"show me what you built" it puts the result in a card. If it guesses
wrong, say which lane you meant — and if the same wrong guess happens
twice, it gets a ticket for a prompt fix. That is the whole system.