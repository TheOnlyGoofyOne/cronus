# Blueprint — [Project name] ([PREFIX])

> What this is: the build plan — the spine, the decisions, the estimates, and the pre-determined verification battery. Written and ruled with Alan BEFORE code moves. Plan is not permission.

## Purpose

_What this project is and why it exists. A few sentences._

## Decision — IS / IS NOT

_What this project IS, and equally what it IS NOT. The boundaries that keep scope honest._

## The spine

_Milestones in build order — core functions first, then the hardest complexity, then easy add-ons. Each milestone: what it delivers, its estimate in agent-minutes with a named anchor, and what it gates on._

### [Milestone name]

- Delivers:
- Estimate: _agent-minutes, anchor: [named prior commit or ticket]_
- Gates on:

**Total estimate:** _sum of milestone estimates in agent-minutes, with the human steps labeled. This number is the promise — the close below compares against it._

## The verification battery

_Pre-determined BEFORE code is written. Lettered tests (A, B, C...). Each: what it proves, and whether it is a solo test or needs Alan's hands or eyes. Alan-eyes tests sit at the END._

- **A.** _what it proves — solo / Alan-eyes_

## Hard rules

_Constraints that cannot be broken during the build — local-first, words-not-glyphs, push only on trigger, and anything else this project is bound by._

## Rollback

_If this build goes wrong, how we back it out safely._

## Open questions

_What is still undecided, parked, or awaiting a ruling._

## Build log

_Chronology as it happens: date, what was done, verdicts, flubs caught. Newest entry at the bottom._

### Actual vs estimate (written AT CLOSE, never skipped)

_The comparison table. Fill it the session the build closes — a build that does not compare itself to its promise did not finish honestly._

| Milestone | Estimate (agent-min) | Actual (agent-min) | Why the gap |
| --- | --- | --- | --- |
| [M0] | | | |
| **Total** | | | |

- **Estimate origin:** _which anchor the promise was pulled from._
- **What the gap taught us:** _multiplier check — did spec-first hold? what would we re-anchor next time?_