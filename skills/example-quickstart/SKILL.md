name: example-quickstart
description: A minimal example skill showing the SKILL.md format — copy this folder to start your own skill.

# Example: Quickstart

This is a bundled example skill. It exists to show the shape of a skill:

- **One folder per skill** inside the skills folder (`%APPDATA%\CRONUS\SKILLS`), named in kebab-case.
- **`SKILL.md`** in that folder, starting with `name:` and `description:` front-matter.
- The `description` line is the **activation trigger** — it is what appears in
  the skills index in the system prompt, so write it so the right tasks match it.
- The rest of the file is read in full (with `fs_read`) only when a task matches.

## How to use this example

Copy this folder, rename it, and rewrite the body with your own rules.
Skills are instructions, not code — plain Markdown that tells you how to
behave on a class of task. Delete or keep this one, your call.