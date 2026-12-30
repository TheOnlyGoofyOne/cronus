import { app } from 'electron'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { cronusRoot } from '../dataPaths'

/**
 * Single source of truth for where skills live (CRN-20, Alan's ruling
 * 2026-12-30): ONE home — <cronus root>\user-skills. The old two-home setup
 * (repo-shipped `skills/` defaults merged with the user home on first run)
 * is retired: the shipped default folder was mostly empty and the merge
 * only ever created a second place to look. One folder, in the Cronus home
 * (CRN-19 law), ships nowhere. This is the folder Settings → "Open Skills
 * Folder" opens for drop-in, and the only place she ever writes a new skill.
 */

/** the one skills home — lives in the Cronus home (CRN-19), ships nowhere */
export function userSkillsFolder(): string {
  return join(cronusRoot(), 'user-skills')
}

/**
 * Best-effort: make sure the skills home exists (fresh installs get an empty
 * folder they can drop skills into). Never fatal, never touches an existing
 * home — what lives there belongs to the user.
 */
export function ensureSkillsHome(): void {
  try {
    const home = userSkillsFolder()
    if (!existsSync(home)) mkdirSync(home, { recursive: true })
  } catch {
    /* seeding is best-effort, never fatal */
  }
}

/** every skill visible to her — the one home, one skill per subfolder */
export function skillNames(): { name: string; dir: string }[] {
  const out: { name: string; dir: string }[] = []
  try {
    const root = userSkillsFolder()
    if (existsSync(root)) {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        if (e.isDirectory()) out.push({ name: e.name, dir: join(root, e.name) })
      }
    }
  } catch {
    /* unreadable home — skip it, never crash a turn */
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}