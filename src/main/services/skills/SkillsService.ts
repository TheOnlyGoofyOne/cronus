import { shell } from 'electron'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, normalize } from 'node:path'
import type { SkillInfo } from '@shared/types'
import type { SettingsService } from '../SettingsService'

/**
 * The skills layer's Settings-side twin of AIService.skillsIndex(): lists
 * <COSMOS>/SKILLS/<name>/SKILL.md files and parses their front-matter so the
 * settings UI can show each skill (name + activation trigger) and reveal it.
 * Rebuilt from disk on every call — a skill saved mid-session shows up in
 * Settings on the next refresh, same as in her system prompt on the next turn.
 */
export class SkillsService {
  constructor(private settings: SettingsService) {}

  /** canonical skills home — one level up from the workspace root */
  async folder(): Promise<string> {
    const root = normalize(await this.settings.get().workspaceRoot ?? '')
    return root ? join(root, '..', 'SKILLS') : ''
  }

  /** parse the simple `key: value` front-matter block of a SKILL.md */
  private parseFrontMatter(text: string): { name: string; description: string } {
    const grab = (key: string): string => {
      const m = text.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))
      return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''
    }
    return { name: grab('name'), description: grab('description') }
  }

  /** every skill folder with its parsed front-matter — newest folder last */
  async list(): Promise<SkillInfo[]> {
    const root = await this.folder()
    if (!root || !existsSync(root)) return []
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => {
          const path = join(root, e.name, 'SKILL.md')
          const fm = existsSync(path)
            ? this.parseFrontMatter(readFileSync(path, 'utf8'))
            : { name: '', description: '' }
          return {
            id: e.name,
            name: fm.name || e.name,
            description: fm.description,
            path
          }
        })
        .sort((a, b) => a.id.localeCompare(b.id))
    } catch {
      return [] // unreadable folder — empty list, not a crash
    }
  }

  /** open the whole skills folder in Explorer (the "add more" affordance) */
  async revealFolder(): Promise<void> {
    const root = await this.folder()
    if (root && existsSync(root)) shell.openPath(root)
    else if (root) {
      // folder not created yet — create it, then open it
      const { mkdirSync } = await import('node:fs')
      mkdirSync(root, { recursive: true })
      shell.openPath(root)
    }
  }

  /** reveal one SKILL.md in Explorer */
  async reveal(path: string): Promise<void> {
    if (path && existsSync(path)) shell.showItemInFolder(path)
  }
}