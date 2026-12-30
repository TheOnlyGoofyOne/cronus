# Bugs — [Project name] ([PREFIX])

> What this is: the treasure trove — every bug we hit and how we killed it. Written the moment a bug is fixed, never later. Troubleshooting starts HERE: query this doc before looking at build structure.

## Entry shape (locked)

_Every bug gets one block with all five fields. A bug without a regression guard is on loan._

### [Short title of the bug]

- **Symptom:** _what we saw, in the real words someone would search for_
- **Root cause:** _what was actually wrong_
- **Fix:** _what we changed, commit hash if there is one_
- **How we found it:** _the search path that got us there — this saves the next hour_
- **Regression guard:** _the test that keeps it dead_

## Promotion rule

_When the same bug class appears in a second project, it graduates to a house lesson — a skill update or a hard rule. Note the promotion here._