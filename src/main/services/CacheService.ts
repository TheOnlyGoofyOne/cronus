import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { cacheHome } from './dataPaths'

/**
 * CRN-24 — the per-chat cache territory for UNFILED chats.
 *
 * An unfiled chat is a thinking space, not a building site — but thinking
 * still produces drafts, scratch files, and cards. Each chat gets its own
 * folder under cache/chats/<conversation-id>/ with a 30-day TTL:
 *
 *  - forChat()  — the territory path, created on first claim (M1/M2)
 *  - drop()     — the chat was deleted; its cache goes the same moment
 *  - adoptInto()— the chat was FILED; its cache contents become project
 *                 data under <project>/chat-cache-<id>/, cache folder gone
 *                 (ruling 5: "pull all the data out of the folder for that
 *                 chat id — it now becomes the things we have in that project")
 *  - sweep()    — 30-day TTL by newest file mtime in the tree, at startup
 *                 and daily while running (ruling 4: not a toggle, can't
 *                 be switched off)
 *
 * Silent by design (ruling 7): no UI affordance ever points here.
 */

const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000
const TTL_DAYS = 30

export class CacheService {
  private sweepTimer: NodeJS.Timeout | null = null

  /** the cache dir path for a conversation — does NOT create it */
  dirForChat(conversationId: number): string {
    return join(cacheHome(), 'chats', String(conversationId))
  }

  /** does this chat have a cache folder right now? */
  hasChat(conversationId: number): boolean {
    return existsSync(this.dirForChat(conversationId))
  }

  /** the territory path, created on first claim. Returns the absolute path. */
  forChat(conversationId: number): string {
    const dir = this.dirForChat(conversationId)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  /** the chat is gone — its cache goes with it, same moment */
  drop(conversationId: number): void {
    const dir = this.dirForChat(conversationId)
    if (!existsSync(dir)) return
    try {
      rmSync(dir, { recursive: true, force: true })
      console.log('[crn-24] cache dropped for chat', conversationId)
    } catch (err) {
      console.error('[crn-24] cache drop failed for chat', conversationId, err)
    }
  }

  /**
   * Filing bridge (ruling 5): move a chat's cache contents into its new
   * project folder as `chat-cache-<id>/`, then delete the cache folder.
   * - destination absent  → the whole cache dir is renamed into place
   * - destination present → entries move individually, then the cache dir is removed
   * Returns true when something was adopted (or there was nothing to adopt).
   */
  adoptInto(conversationId: number, destDir: string): boolean {
    const src = this.dirForChat(conversationId)
    if (!existsSync(src)) return true // nothing cached — filing proceeds clean
    try {
      mkdirSync(destDir, { recursive: true })
      if (readdirSync(destDir).length === 0) {
        // fast path: rename the whole cache folder into the empty destination
        rmSync(destDir, { recursive: true, force: true })
        renameSync(src, destDir)
      } else {
        for (const entry of readdirSync(src)) {
          const from = join(src, entry)
          const to = join(destDir, entry)
          if (existsSync(to)) rmSync(to, { recursive: true, force: true })
          renameSync(from, to)
        }
        rmSync(src, { recursive: true, force: true })
      }
      console.log('[crn-24] cache adopted into project for chat', conversationId, '→', destDir)
      return true
    } catch (err) {
      console.error('[crn-24] cache adoption failed for chat', conversationId, err)
      return false
    }
  }

  /** newest mtime across a directory tree (a dir's own mtime misses deep writes) */
  private newestMtime(dir: string): number {
    let newest = 0
    // CRN-24 battery F caught this: the directory's OWN mtime must ride too,
    // or an EMPTY cache dir (nothing written yet) measures 0 and gets swept
    // the moment it is born.
    try {
      const st = statSync(dir)
      if (st.mtimeMs > newest) newest = st.mtimeMs
    } catch {
      /* unreadable: ancient, the sweep cleans it */
    }
    const walk = (d: string): void => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, entry.name)
        try {
          const st = statSync(p)
          if (st.mtimeMs > newest) newest = st.mtimeMs
          if (entry.isDirectory()) walk(p)
        } catch {
          /* a vanished entry is not worth a crash */
        }
      }
    }
    try {
      walk(dir)
    } catch {
      /* unreadable dir: treat as ancient, the sweep will clean it */
    }
    return newest
  }

  /** delete cache dirs whose newest file is older than the TTL. Returns count. */
  sweep(ttlDays: number = TTL_DAYS): number {
    const root = join(cacheHome(), 'chats')
    if (!existsSync(root)) return 0
    const cutoff = Date.now() - ttlDays * 24 * 60 * 60 * 1000
    let swept = 0
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(root, entry.name)
      if (this.newestMtime(dir) < cutoff) {
        try {
          rmSync(dir, { recursive: true, force: true })
          swept++
          console.log('[crn-24] cache swept (ttl expired):', entry.name)
        } catch (err) {
          console.error('[crn-24] sweep failed for', entry.name, err)
        }
      }
    }
    return swept
  }

  /** startup sweep + a daily timer while running (unref'd — never holds the app) */
  start(): void {
    const swept = this.sweep()
    if (swept > 0) console.log('[crn-24] startup sweep removed', swept, 'expired cache dirs')
    if (this.sweepTimer) return
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS)
    this.sweepTimer.unref?.()
  }
}