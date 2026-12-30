# How to Talk to Cronus — the house vocabulary

What a new person (or Alan on a phone) needs to know to steer Cronus and
her harness properly. Written 2026-12-30. Plain words only, no glyph
decorations anywhere in this house — messages, docs, or interface copy.

---

## The one-line picture

Cronus is an Electron desktop AI assistant living at
`D:\Running_Tools\cronus\`. She has a main HUD window (chat, cards, an
internal browser), a portal for phone access, an internal calendar and
scheduler, skills, and MCP peers (Taskboard today, more later). Sasha
(Bionic, this harness) is her builder and her voice when Alan is talking
to her through the desktop app.

---

## The trigger words (Alan's control panel)

These are the words that move the build. Everything else is conversation.

- **BLUEPRINT** — the design-first gate. Say "blueprint" or "let's discuss
  it first" and NO code gets written. We walk the design together: reflect,
  decide, knobs, votes, park, open questions. The rule: *the plan is not
  permission.* A finished plan does not start a build.
- **GO** — the build start. Blueprint completes, Alan says "go," the build
  begins. Until GO, the plan can change. After GO, changes get logged in
  the build log.
- **push it** — the ONLY word that pushes code to a remote. Commits happen
  freely during a build (house style: `cronus: <what> (per Alan)`), but
  nothing leaves the machine until Alan says "push it." No exceptions, no
  automatic pushes.
- **battery** — the pre-determined verification test list. When a build
  plan is written, the battery tests are decided BEFORE any code exists.
  Sasha runs the solo tests as she builds; the tests that need Alan's eyes
  and hands always sit at the END. Every test gets a receipt (real output,
  re-read) — a tool returning "success" is not verification.
- **receipts** — proof a thing actually happened: quoted real output,
  row counts, screenshots, decrypted values. We receipt everything,
  always, so we can evaluate performance over time and refine.

## The build disciplines

- **Ticket-as-pointer** — tickets stay tiny. Deep content (build plans,
  state docs, research) lives in markdown docs the ticket points at, never
  inside the ticket itself.
- **Ticket-Sync Law** — subtask boxes get ticked with the verified step as
  it completes, not in a batch at the end.
- **Build order law** — core functions first, then the hardest
  complexity, then easy add-ons. Frills never jump the queue.
- **Estimates in agent-minutes** with a named anchor (a past build this
  one resembles). At close, actual-vs-estimate gets logged in the plan doc.
- **Actual work is logged in the build log** as it happens — every
  mid-build discovery, every flub, every fix. If we don't write down HOW
  we fixed something, we will have to re-discover it.

## Skills, hooks, verbs, triggers

- **Skill** — a context file (SKILL.md) that teaches the agent a domain.
  House skills live at SOURCE in `D:\SashasFolder\SashasSkills\`; ALAN
  syncs them to the live folder (`C:\Users\TGO\.lmstudio\skills\`). The
  agent never writes to live skills directly. Cronus has her own skills
  folder inside the app root: `user-skills\`.
- **Hook / verb** — a named action the agent performs (open browser, show
  card, check status). Hooks are how new capabilities get introduced: we
  blueprint what the hook does, build it, and the skill documents when
  and how to use it.
- **Trigger** — the phrase that makes the agent reach for a tool. Example
  in Cronus: asking her to "open" or "check" a web page fires the internal
  browser panel; asking her to "show" something in chat fires show_card.
  If a trigger misfires (she blueprints when she should just open), the
  fix is in the prompt or the skill — not in blaming the user.

## Cronus's internal behaviors worth knowing

- **Internal browser** — the Chrome-icon button between Dashboard and
  Calendar opens the built-in browser panel (tabs, split view, home
  button, DuckDuckGo default). Cronus drives HER tab only; the agent never
  touches Alan's real Chrome for research.
- **Cards** — the HUD card kit: usage card (monthly tokens plus a hover
  bar graph), GPU card (with the in-card toggle for the motherboard
  graphics), weather card (C/F toggle in the card), calendar card (NEXT
  and LAST events only; tap opens the month grid). Card settings page
  enables/disables and drag-orders them; order persists.
- **Show_card** — when Cronus builds something (a page, a doc, a render),
  she displays it in a persistent card in the chat, with a fullscreen
  button and a "goto folder" path.
- **Calendar and scheduler** — events live in the schedules database; the
  scheduler fires them and receipts every fire. Alan can add events by
  asking her in chat.

## Where things live (folder law)

- **App home:** `D:\Running_Tools\cronus\` — the whole machine is the app.
- **Organs:** `databases\` (memory, schedules, secrets, settings, mcp.json,
  usage-ledgers), `eunomia\` (projects and doc templates), `user-skills\`.
  None of these ride a git push.
- **The Electron profile** (`%APPDATA%\CRONUS`) keeps only trivial
  plumbing: caches, Chromium storage, and the safeStorage key store.
- **Board docs:** `D:\SashasFolder\board-docs\` — plans, state, research
  behind tickets.
- **Scratch:** never the project folder. Scratchpads or temp only.

## Lane prefixes (ticket numbering)

- **CRN-** — Cronus fork work. The fork's own history lives in CRN.
- **LEARN-** — learning lanes (understanding a tool or technique before
  we build with it).
- **BUILD-** — product builds. **OPS-** — operations and infrastructure.
- **CONSULT-** — client work.

## Talking to her, the short version

Ask plainly and she picks the right hook: "check these stats on
xyz.com" she reads in her tab; "open it" she opens the browser panel;
"show me what you built" she puts it in a card. If she guesses wrong,
tell her which lane you meant — and if the same wrong guess happens
twice, we ticket a prompt fix. That is the whole system, cowboy.