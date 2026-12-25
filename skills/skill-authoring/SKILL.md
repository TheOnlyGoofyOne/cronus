name: skill-authoring
description: When to create a new skill and how to write a good SKILL.md — the rules for durable lessons, gotchas, and workflows.

# Skill Authoring

Create a NEW skill folder (never edit an unrelated one) when any of these happen:

1. **A durable lesson is learned** — a failure mode, a gotcha, a workaround
   that would save time next month. If it will matter again, it is a skill.
2. **A repeated workflow emerges** — the same multi-step procedure run three
   times is a pipeline worth writing down.
3. **The user corrects a habit twice** — the second correction becomes a rule.

## Writing rules

- **Front-matter is the contract.** `name:` (kebab-case, matches the folder)
  and `description:` (one sentence, the activation trigger — make the tasks
  that should match it obvious from this line alone).
- **Body = instructions, not essays.** Bullet the rules. Lead with the
  one that prevents the worst failure. Include exact commands, paths, and
  versions when they matter.
- **One skill, one job.** If it needs two `description` triggers, it is
  two skills.
- **Never store secrets** — no API keys, tokens, or passwords in a SKILL.md.
- **Say when it expires.** If a skill describes a temporary workaround,
  note what makes it obsolete so it gets deleted, not ossified.

## Where skills live

`%APPDATA%\CRONUS\SKILLS\<name>\SKILL.md` — the same folder Settings →
"Open Skills Folder" opens. New skills are picked up on the next turn with
no restart.