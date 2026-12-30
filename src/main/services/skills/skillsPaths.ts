import { app } from 'electron'
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { cronusRoot } from '../dataPaths'

/**
 * Single source of truth for where skills live (CRN-8 storage revamp).
 *
 *   1. bundled defaults — the repo's `skills/` folder, shipped read-only with
 *      every install (dev: repo root; packaged: inside app.asar).
 *   2. user home — <cronus root>\user-skills (CRN-19: the Cronus home owns
 *      its organs; the Electron profile keeps only plumbing. NOT named
 *      "SKILLS" — Windows is case-blind, so it would collide with the
 *      bundled skills/ folder at the repo root). This is the
 *      folder Settings → "Open Skills Folder" opens for drop-in, and the only
 *      place she ever writes a new skill.
 *
 * ensureSkillsHome() runs ONCE per install: on the first run it creates the
 * user home, seeds it from the bundled defaults, and migrates any skills
 * found at the legacy workspace-anchored location (<workspaceRoot>/../SKILLS)
 * over the top — the user's own old skills win over bundled examples. After
 * that first seed the home belongs to the user; it is never touched again
 * (no resurrection of deleted examples, no re-migration).
 */

/** the user's skills home — lives in the Cronus home (CRN-19), ships nowhere */
export function userSkillsFolder(): string {
  return join(cronusRoot(), 'user-skills')
}

/** repo-shipped example skills (dev: project root; packaged: inside asar) */
export function bundledSkillsFolder(): string {
  return join(app.getAppPath(), 'skills')
}

/** legacy anchor (pre-CRN-8): one level up from the workspace root */
export function legacySkillsFolder(workspaceRoot?: string): string {
  const root = workspaceRoot ? normalize(workspaceRoot) : ''
  return root ? join(root, '..', 'SKILLS') : ''
}

/** copy a directory tree; entries that already exist at dest are skipped */
function copyTreeSkipExisting(src: string, dest: string): void {
  if (!existsSync(src)) return
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const d = join(dest, entry.name)
    if (existsSync(d)) continue
    if (entry.isDirectory()) {
      mkdirSync(d, { recursive: true })
      copyTreeSkipExisting(s, d)
    } else {
      cpSync(s, d)
    }
  }
}

/** copy a directory tree; src wins on clashes (used for the legacy migration) */
function copyTreeOverwrite(src: string, dest: string): void {
  if (!existsSync(src)) return
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const d = join(dest, entry.name)
    if (entry.isDirectory()) {
      mkdirSync(d, { recursive: true })
      copyTreeOverwrite(s, d)
    } else {
      cpSync(s, d)
    }
  }
}

/**
 * Idempotent first-run seed: create the user home, drop in the bundled
 * defaults, migrate the legacy folder over them. Best-effort — an unreadable
 * source never blocks a turn or a settings page.
 */
export function ensureSkillsHome(legacyWorkspaceRoot?: string): void {
  try {
    const home = userSkillsFolder()
    const fresh = !existsSync(home)
    if (!fresh) return // seeded once; the home belongs to the user from here
    mkdirSync(home, { recursive: true })
    copyTreeSkipExisting(bundledSkillsFolder(), home)
    const legacy = legacySkillsFolder(legacyWorkspaceRoot)
    if (legacy && existsSync(legacy)) copyTreeOverwrite(legacy, home)
  } catch {
    /* seeding is best-effort, never fatal */
  }
}

/** every skill visible to her — bundled + user merged, user wins on clashes */
export function skillNames(): { name: string; dir: string }[] {
  const out = new Map<string, string>()
  for (const root of [bundledSkillsFolder(), userSkillsFolder()]) {
    try {
      if (!existsSync(root)) continue
      for (const e of readdirSync(root, { withFileTypes: true })) {
        if (e.isDirectory()) out.set(e.name, join(root, e.name))
      }
    } catch {
      /* unreadable source — skip it, never crash a turn */
    }
  }
  return [...out.entries()]
    .map(([name, dir]) => ({ name, dir }))
    .sort((a, b) => a.name.localeCompare(b.name))
}