# Eunomia project-doc templates

> What this folder is: the six documents every Eunomia project is born with.
> The birth mechanism (`scripts/eunomia-new-project.mjs`) copies this set
> into the new project folder, so every project looks identical the moment
> it is opened. This folder is the template set — NOT a project.

## The scaffold these templates produce

A project is born at `eunomia\<PREFIX>\` (the `eunomia\` folder at the Cronus
root — locked 2026-12-30, CRN-18 open question closed by Alan's ruling):

```
eunomia/<PREFIX>/
  research.md      what we learned BEFORE building
  blueprint.md     the plan: spine, decisions, estimates, pre-determined battery
  worklog.md       the HOW: narrative record, as it happens
  bugs.md          the treasure trove: every bug hit and how it was killed
  testing.md       battery results: per-test verdicts and receipts
  notes.md         observations, ideas, parked thoughts — the scratch layer
  cards/           show_card artifacts (created empty at birth)
```

Plus, as a project grows:
- `<PREFIX>-<n>-<slug>.md` — ticket detail docs, pointer-hung off SQL rows.

Project folders are DATA — gitignored. Only this template set rides the repo.

## How they get filled

The templates carry descriptive headings and light guidance. The SKILL
directs the AI on how to fill each one correctly — the bug-ledger skill
governs bugs.md, and the orchestration skill governs the rest. Structure
lives in the template; discipline lives in the skill.