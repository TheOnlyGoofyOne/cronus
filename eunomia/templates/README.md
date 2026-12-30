# Eunomia project-doc templates — review staging copy

> What this folder is: the six documents every Eunomia project is born with, staged here for Alan to review before they become the build's saved templates. This is NOT a project — it is the template set.

## The scaffold these templates produce

When a project is born, its mechanism copies this set into the project folder, so every project looks identical the moment it is opened:

```
Projects/<PREFIX>/
  research.md      what we learned BEFORE building
  blueprint.md     the plan: spine, decisions, estimates, pre-determined battery
  worklog.md       the HOW: narrative record, as it happens
  bugs.md          the treasure trove: every bug hit and how it was killed
  testing.md       battery results: per-test verdicts and receipts
  notes.md         observations, ideas, parked thoughts — the scratch layer
```

Plus, as a project grows:
- `<PREFIX>-<n>-<slug>.md` — ticket detail docs, pointer-hung off SQL rows.
- `cards/` — show_card artifacts.

## How they get filled

The templates carry descriptive headings and light guidance. The SKILL directs the AI on how to fill each one correctly — the bug-ledger skill governs bugs.md, and the orchestration/scaffold skill governs the rest. Structure lives in the template; discipline lives in the skill.

## Status

Review copy. Once approved and the permanent D: path is locked (CRN-18 open question #6), this set is saved as the build's templates and this staging folder is removed.