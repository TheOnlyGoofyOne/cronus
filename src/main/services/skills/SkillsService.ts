import { shell } from 'electron'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SkillInfo } from '@shared/types'
import type { SettingsService } from '../SettingsService'
import { ensureSkillsHome, skillNames, userSkillsFolder } from './skillsPaths'

/**
 * The skills layer's Settings-side twin of AIService.skillsIndex(). Since
 * CRN-20 the skills home is ONE folder — <cronus root>\user-skills (see
 * skillsPaths.ts). list() parses each SKILL.md's front-matter so the settings
 * UI can show every skill (name + activation trigger) and reveal it.
 * Rebuilt from disk on every call — a skill dropped in mid-session shows up
 * in Settings on the next refresh, same as in her system prompt next turn.
 */
export class SkillsService {
  constructor(private settings: SettingsService) {}

  /** the one skills home — always the Cronus home, never workspace-relative */
  async folder(): Promise<string> {
    ensureSkillsHome()
    return userSkillsFolder()
  }

  /** parse the simple `key: value` front-matter block of a SKILL.md */
  private parseFrontMatter(text: string): { name: string; description: string } {
    const grab = (key: string): string => {
      const m = text.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))
      return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''
    }
    return { name: grab('name'), description: grab('description') }
  }

  /** every skill folder with parsed front-matter */
  async list(): Promise<SkillInfo[]> {
    ensureSkillsHome()
    return skillNames().map(({ name, dir }) => {
      const path = join(dir, 'SKILL.md')
      const fm = existsSync(path)
        ? this.parseFrontMatter(readFileSync(path, 'utf8'))
        : { name: '', description: '' }
      return {
        id: name,
        name: fm.name || name,
        description: fm.description,
        path
      }
    })
  }

  /** open the skills home in Explorer (the "add more" affordance) */
  async revealFolder(): Promise<void> {
    ensureSkillsHome()
    const root = userSkillsFolder()
    if (!existsSync(root)) mkdirSync(root, { recursive: true })
    await shell.openPath(root)
  }

  /** reveal one SKILL.md in Explorer */
  async reveal(path: string): Promise<void> {
    if (path && existsSync(path)) shell.showItemInFolder(path)
  }
}