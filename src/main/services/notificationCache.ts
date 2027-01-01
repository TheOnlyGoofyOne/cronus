/**
 * CRN-41 — the notification cache. Every notification Cronus sends (or
 * chooses NOT to send) lands here first, so "what did I miss?" has an
 * answer even after ntfy.sh expires the message (12h) and the watchdog
 * receipts prune (newest 50). Alan's ruling: "we should be cache'ing
 * them." 30-day retention (Sasha default, vetoable).
 *
 * House laws honored:
 *  - NO electron imports — battery scripts import this module directly
 *    under node 26 type stripping with a temp db path.
 *  - logNotification NEVER throws — a cache failure must not kill a
 *    push or a turn.
 *  - Short-lived DatabaseSync connections per write/read (PushEventService
 *    holds cronus-schedules.db open persistently; busy_timeout bridges).
 */

export type NotificationKind =
  | 'alert'
  | 'recovery'
  | 'blip'
  | 'flap'
  | 'queued'
  | 'flush'
  | 'brief'
  | 'reminder'
  | 'report'
  | 'push-failed'

export interface NotificationEntry {
  /** ISO fired_at — when the notification happened (or was observed) */
  firedAt: string
  kind: NotificationKind
  topic: string
  title: string
  body: string
  priority: string
  /** true = delivered, false = attempted and failed, null = not a push (blip/flap/queued) */
  delivered: boolean | null
  /** watcher id / schedule label / service name — who asked for it */
  source: string
}

export interface NotificationRow extends NotificationEntry {
  id: number
}

interface SqliteDatabase {
  exec(sql: string): void
  close(): void
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
}

const RETENTION_DAYS = 30

let dbPath: string | null = null
let dbCtor: (new (p: string) => SqliteDatabase) | null = null
let schemaReady = false
let loadFailed = false

/** wire the db home at startup (index.ts): the push domain's existing home */
export function initNotificationCache(path: string): void {
  dbPath = path
  schemaReady = false
}

/** true when initNotificationCache gave us a home — pushNtfy checks this */
export function cacheInitialized(): boolean {
  return dbPath !== null && !loadFailed
}

async function open(): Promise<SqliteDatabase | null> {
  if (!dbPath || loadFailed) return null
  if (!dbCtor) {
    try {
      const mod = await import('node:sqlite')
      dbCtor = mod.DatabaseSync as unknown as new (p: string) => SqliteDatabase
    } catch {
      loadFailed = true
      return null
    }
  }
  try {
    const db = new dbCtor(dbPath)
    db.exec('PRAGMA busy_timeout = 5000')
    if (!schemaReady) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS notification_cache (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          fired_at TEXT NOT NULL,
          kind TEXT NOT NULL,
          topic TEXT,
          title TEXT,
          body TEXT,
          priority TEXT,
          delivered INTEGER,
          source TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_notification_cache_fired
          ON notification_cache (fired_at);
      `)
      schemaReady = true
    }
    return db
  } catch {
    return null
  }
}

function rowToEntry(r: Record<string, unknown>): NotificationRow {
  return {
    id: Number(r.id),
    firedAt: String(r.fired_at),
    kind: String(r.kind) as NotificationKind,
    topic: String(r.topic ?? ''),
    title: String(r.title ?? ''),
    body: String(r.body ?? ''),
    priority: String(r.priority ?? ''),
    delivered: r.delivered === null || r.delivered === undefined ? null : !!r.delivered,
    source: String(r.source ?? '')
  }
}

/**
 * Log one notification. NEVER throws — every failure path swallows and
 * warns. Prunes past 30-day retention on every write (cheap: indexed).
 */
export async function logNotification(entry: NotificationEntry): Promise<void> {
  try {
    const db = await open()
    if (!db) return
    try {
      db.prepare(
        `INSERT INTO notification_cache
           (fired_at, kind, topic, title, body, priority, delivered, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        entry.firedAt || new Date().toISOString(),
        entry.kind,
        entry.topic,
        entry.title,
        entry.body,
        entry.priority || 'default',
        entry.delivered === null ? null : entry.delivered ? 1 : 0,
        entry.source
      )
      const cutoff = new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString()
      db.prepare('DELETE FROM notification_cache WHERE fired_at < ?').run(cutoff)
    } finally {
      db.close()
    }
  } catch (err) {
    console.warn('[notificationCache] log failed (swallowed):', err)
  }
}

/** the review reader — newest first */
export async function recentNotifications(limit = 20): Promise<NotificationRow[]> {
  try {
    const db = await open()
    if (!db) return []
    try {
      const rows = db
        .prepare(
          'SELECT * FROM notification_cache ORDER BY fired_at DESC, id DESC LIMIT ?'
        )
        .all(limit)
      return (rows as Record<string, unknown>[]).map(rowToEntry)
    } finally {
      db.close()
    }
  } catch (err) {
    console.warn('[notificationCache] read failed (swallowed):', err)
    return []
  }
}