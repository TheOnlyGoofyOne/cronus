import { app, BrowserWindow, Notification } from 'electron'
import { join } from 'path'

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
    get(...params: unknown[]): unknown
  }
}

/** How a schedule fires once its time arrives. */
export type ScheduleKind = 'oneshot' | 'daily'

export interface Schedule {
  id: number
  /** what the user asked for — shown in the calendar UI and the fire toast */
  label: string
  /** the prepared prompt routed through the agent loop when it fires */
  prompt: string
  kind: ScheduleKind
  /** ISO datetime — first fire for oneshot, next occurrence for daily */
  nextFireAt: string
  /** ISO datetime of the last actual fire (audit trail) */
  lastFiredAt: string | null
  createdAt: string
  enabled: boolean
}

/** callback invoked when a schedule fires — index.ts wires it to AIService.chat + toast */
export type ScheduleFireHandler = (schedule: Schedule) => void

const HEARTBEAT_MS = 30_000

/** parse an ISO datetime or Date; null when unparseable */
function toDate(iso: string): Date | null {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d
}

function toIso(d: Date): string {
  return d.toISOString()
}

/**
 * Timers that survive window hide/minimize (backgroundThrottling is off) and
 * app restarts (SQLite, not setInterval alone). A 30s heartbeat compares
 * `nextFireAt` against the wall clock; due schedules fire through the agent
 * loop and rearm (oneshot → disabled, daily → next 24h). Missed fires while
 * the app was dead are detected on init() and fire immediately — a 7AM daily
 * job that died at 6AM must not stay silent until tomorrow.
 */
export class SchedulerService {
  private db: SqliteDatabase | null = null
  private timer: NodeJS.Timeout | null = null
  private onFire?: ScheduleFireHandler
  private win: (() => BrowserWindow | null) | null = null

  constructor() {}

  /** wire the fire handler and window accessor (set once at startup) */
  wire(onFire: ScheduleFireHandler, getWindow: () => BrowserWindow | null): void {
    this.onFire = onFire
    this.win = getWindow
  }

  async init(): Promise<void> {
    const dir = app.getPath('userData')
    try {
      const sqlite = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (path: string) => SqliteDatabase
      }
      this.db = new sqlite.DatabaseSync(join(dir, 'cronus-schedules.db'))
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schedules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          label TEXT NOT NULL,
          prompt TEXT NOT NULL,
          kind TEXT NOT NULL,
          next_fire_at TEXT NOT NULL,
          last_fired_at TEXT,
          created_at TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1
        );
      `)
      console.log('[scheduler] node:sqlite active')
    } catch (err) {
      console.warn('[scheduler] node:sqlite unavailable, scheduler dormant:', err)
      return
    }
    // catch-up fires: anything overdue while we were dead fires now
    this.heartbeat()
    this.timer = setInterval(() => this.heartbeat(), HEARTBEAT_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  // ── data access ──────────────────────────────────────────────────────

  add(label: string, prompt: string, kind: ScheduleKind, when: Date): number {
    if (!this.db) throw new Error('scheduler not initialized')
    // UI quick-add passes only a label — the label doubles as the fired prompt
    const finalPrompt = prompt.trim() || label.trim()
    const row = this.db
      .prepare(
        `INSERT INTO schedules (label, prompt, kind, next_fire_at, last_fired_at, created_at, enabled)
         VALUES (?, ?, ?, ?, NULL, ?, 1)`
      )
      .run(label, finalPrompt, kind, toIso(when), toIso(new Date())) as { lastInsertRowid: number }
    return Number(row.lastInsertRowid)
  }

  cancel(id: number): boolean {
    if (!this.db) return false
    const r = this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id) as {
      changes: number | bigint
    }
    return Number(r.changes) > 0
  }

  list(): Schedule[] {
    if (!this.db) return []
    const rows = this.db
      .prepare('SELECT * FROM schedules ORDER BY enabled DESC, next_fire_at ASC')
      .all() as Record<string, unknown>[]
    return rows.map((r) => ({
      id: Number(r.id),
      label: String(r.label),
      prompt: String(r.prompt),
      kind: String(r.kind) as ScheduleKind,
      nextFireAt: String(r.next_fire_at),
      lastFiredAt: r.last_fired_at ? String(r.last_fired_at) : null,
      createdAt: String(r.created_at),
      enabled: Number(r.enabled) === 1
    }))
  }

  // ── the heartbeat ────────────────────────────────────────────────────

  private heartbeat(): void {
    if (!this.db) return
    const due = this.db
      .prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_fire_at <= ? ORDER BY next_fire_at ASC')
      .all(toIso(new Date())) as Record<string, unknown>[]
    for (const row of due) {
      const schedule: Schedule = {
        id: Number(row.id),
        label: String(row.label),
        prompt: String(row.prompt),
        kind: String(row.kind) as ScheduleKind,
        nextFireAt: String(row.next_fire_at),
        lastFiredAt: row.last_fired_at ? String(row.last_fired_at) : null,
        createdAt: String(row.created_at),
        enabled: Number(row.enabled) === 1
      }
      this.fire(schedule)
    }
  }

  private fire(schedule: Schedule): void {
    const now = new Date()
    // audit trail + rearm, written BEFORE the fire handler runs so a handler
    // failure never leaves the row stuck "due" and re-firing every 30s.
    const next =
      schedule.kind === 'daily'
        ? toIso(new Date(now.getTime() + 24 * 60 * 60 * 1000))
        : null
    if (this.db) {
      this.db
        .prepare('UPDATE schedules SET last_fired_at = ?, next_fire_at = ?, enabled = ? WHERE id = ?')
        .run(
          toIso(now),
          next ?? toIso(now), // oneshot: parked at its fired time, disabled below
          schedule.kind === 'oneshot' ? 0 : 1,
          schedule.id
        )
    }
    // OS-level notification as well as the in-app toast — if the HUD is in the
    // tray, the user still sees a 2-minute wake timer fire on the desktop.
    try {
      new Notification({ title: '⏰ Cronus schedule', body: schedule.label }).show()
    } catch {
      /* notification API can be flaky headless — toast below still fires */
    }
    console.log('[scheduler] firing:', schedule.label)
    this.onFire?.(schedule)
  }
}