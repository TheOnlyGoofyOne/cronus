import { BrowserWindow, Notification } from 'electron'
import { join } from 'path'
import { dataHome } from './dataPaths'
import { pushNtfy, outcomeBudget, DEFAULT_NTFY_TOPIC } from './ntfyPush'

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

/** CRN-23: what a schedule DOES when it fires — the event is one of three
 * creatures at birth. notify = a dated tell that buzzes the phone and stops
 * thinking; chat = a dated request the orchestrator works in conversation;
 * both = run it AND report the outcome. */
export type ScheduleMode = 'notify' | 'chat' | 'both'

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
  /** who set it — 'alan' (popup/voice) or 'sasha' (schedule tool in a turn) */
  origin: string
  /** CRN-23: what the event does when it fires */
  mode: ScheduleMode
  /** the conversation the event was born in — null = fresh agentic chat */
  originChatId: number | null
  /** ntfy topic for notify/both pushes — '' = house default */
  ntfyTopic: string
}

/** One fired receipt — append-only, mirrors ScheduleFireMeta in shared types */
export interface FireRecord {
  id: number
  scheduleId: number
  label: string
  firedAt: string
  status: 'dispatched' | 'clean' | 'error' | 'interrupted'
  detail: string | null
  prompt: string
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
    const dir = dataHome() // CRN-19: organs live in the Cronus home, not the profile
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
        CREATE TABLE IF NOT EXISTS schedule_fires (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          schedule_id INTEGER NOT NULL,
          label TEXT NOT NULL,
          prompt TEXT NOT NULL,
          fired_at TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT
        );
      `)
      // origin rides on schedules from the calendar-view build (2026-12-29).
      // Existing databases predate it — guarded ALTER, ignore if already there.
      try {
        this.db.exec(`ALTER TABLE schedules ADD COLUMN origin TEXT NOT NULL DEFAULT 'alan'`)
      } catch {
        /* column already present */
      }
      // CRN-23: three-mode calendar events — additive with defaults, today's
      // behavior ('chat') is the migration floor. Guarded ALTER, same pattern.
      try {
        this.db.exec(`ALTER TABLE schedules ADD COLUMN mode TEXT NOT NULL DEFAULT 'chat'`)
      } catch {
        /* column already present */
      }
      try {
        this.db.exec(`ALTER TABLE schedules ADD COLUMN origin_chat_id INTEGER`)
      } catch {
        /* column already present */
      }
      try {
        this.db.exec(`ALTER TABLE schedules ADD COLUMN ntfy_topic TEXT NOT NULL DEFAULT ''`)
      } catch {
        /* column already present */
      }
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

  add(
    label: string,
    prompt: string,
    kind: ScheduleKind,
    when: Date,
    opts: {
      origin?: string
      mode?: ScheduleMode
      originChatId?: number | null
      ntfyTopic?: string
    } = {}
  ): number {
    if (!this.db) throw new Error('scheduler not initialized')
    // UI quick-add passes only a label — the label doubles as the fired prompt
    const finalPrompt = prompt.trim() || label.trim()
    const mode: ScheduleMode =
      opts.mode === 'notify' || opts.mode === 'both' ? opts.mode : 'chat'
    const row = this.db
      .prepare(
        `INSERT INTO schedules (label, prompt, kind, next_fire_at, last_fired_at, created_at, enabled, origin, mode, origin_chat_id, ntfy_topic)
         VALUES (?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?)`
      )
      .run(
        label,
        finalPrompt,
        kind,
        toIso(when),
        toIso(new Date()),
        opts.origin ?? 'alan',
        mode,
        opts.originChatId ?? null,
        (opts.ntfyTopic ?? '').trim()
      ) as { lastInsertRowid: number }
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
    return rows.map((r) => this.toSchedule(r))
  }

  /** every fired receipt, oldest first — the calendar's history layer */
  fires(): FireRecord[] {
    if (!this.db) return []
    const rows = this.db
      .prepare('SELECT * FROM schedule_fires ORDER BY id ASC')
      .all() as Record<string, unknown>[]
    return rows.map((r) => ({
      id: Number(r.id),
      scheduleId: Number(r.schedule_id),
      label: String(r.label),
      firedAt: String(r.fired_at),
      status: String(r.status) as FireRecord['status'],
      detail: r.detail != null ? String(r.detail) : null,
      prompt: String(r.prompt)
    }))
  }

  /**
   * The renderer reports how a fired schedule's chat turn ended (clean / error
   * + detail). Closes the most recent still-dispatched receipt for that
   * schedule — "we receipt everything, always" (Alan, 2026-12-29).
   * CRN-23: for a both-mode event this close is ALSO the completion report —
   * the director hears the real outcome on the phone (template family:
   * completion / honest failure — never dressed as a win).
   */
  receipt(scheduleId: number, status: 'clean' | 'error' | 'interrupted', detail?: string): void {
    if (!this.db) return
    this.db
      .prepare(
        `UPDATE schedule_fires SET status = ?, detail = ?
         WHERE id = (SELECT id FROM schedule_fires
                     WHERE schedule_id = ? AND status = 'dispatched'
                     ORDER BY id DESC LIMIT 1)`
      )
      .run(status, detail ?? null, scheduleId)
    const row = this.db
      .prepare('SELECT label, mode, ntfy_topic FROM schedules WHERE id = ?')
      .get(scheduleId) as { label: string; mode: string; ntfy_topic: string } | undefined
    if (!row || row.mode !== 'both') return
    const topic = (row.ntfy_topic ?? '').trim() || DEFAULT_NTFY_TOPIC
    const complete = status === 'clean'
    // ASCII-safe titles — pushNtfy sanitizes, but the template stays clean.
    // CRN-32 item 5: an interrupted turn gets its own honest title — never
    // dressed as 'complete', never vague as 'did not complete'.
    const outcome = status === 'interrupted' ? 'interrupted' : complete ? 'complete' : 'did not complete'
    const title = `${row.label} - ${outcome}`
    const body = outcomeBudget(
      detail?.trim() ||
        (status === 'interrupted'
          ? 'The turn was stopped before it finished — work may be in flight.'
          : complete
            ? 'The turn finished without a reported outcome.'
            : 'The turn ended in error.')
    )
    void pushNtfy(topic, title, body, 'high', { source: row.label, kind: 'reminder' }).then((ok) => {
      console.log(
        `[scheduler] both-mode ${outcome} push ${ok ? 'delivered' : 'FAILED'}: ${row.label}`
      )
    })
  }

  private toSchedule(r: Record<string, unknown>): Schedule {
    return {
      id: Number(r.id),
      label: String(r.label),
      prompt: String(r.prompt),
      kind: String(r.kind) as ScheduleKind,
      nextFireAt: String(r.next_fire_at),
      lastFiredAt: r.last_fired_at ? String(r.last_fired_at) : null,
      createdAt: String(r.created_at),
      enabled: Number(r.enabled) === 1,
      origin: r.origin != null ? String(r.origin) : 'alan',
      mode: (r.mode === 'notify' || r.mode === 'both' ? r.mode : 'chat') as ScheduleMode,
      originChatId: r.origin_chat_id != null ? Number(r.origin_chat_id) : null,
      ntfyTopic: r.ntfy_topic != null ? String(r.ntfy_topic) : ''
    }
  }

  // ── the heartbeat ────────────────────────────────────────────────────

  private heartbeat(): void {
    if (!this.db) return
    const due = this.db
      .prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_fire_at <= ? ORDER BY next_fire_at ASC')
      .all(toIso(new Date())) as Record<string, unknown>[]
    for (const row of due) {
      const schedule = this.toSchedule(row)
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
      // THE RECEIPT — written at dispatch, closed by the renderer's outcome
      // report (receipt()). Self-contained: label + prompt ride along so the
      // row survives the schedule being cancelled later.
      this.db
        .prepare(
          `INSERT INTO schedule_fires (schedule_id, label, prompt, fired_at, status, detail)
           VALUES (?, ?, ?, ?, 'dispatched', NULL)`
        )
        .run(schedule.id, schedule.label, schedule.prompt, toIso(now))
    }
    // CRN-23 notify contract (director's words, locked): "ntfy only events
    // fire in the background and are only logged, and the event updated."
    // Zero chat surface, the model never touched — the lifecycle update above
    // already consumed the one-shot / advanced the daily; the push closes the
    // receipt with its real outcome.
    if (schedule.mode === 'notify') {
      console.log('[scheduler] notify fire:', schedule.label)
      void this.pushNotify(schedule)
      return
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

  /**
   * Notify envelope template (CRN-23): event name as title, its text +
   * scheduled time as body. A push failure is an honest receipt, never a
   * silent one.
   */
  private async pushNotify(schedule: Schedule): Promise<void> {
    const topic = schedule.ntfyTopic.trim() || DEFAULT_NTFY_TOPIC
    const when = toDate(schedule.nextFireAt)
    const whenText = when ? when.toLocaleString() : schedule.nextFireAt
    const body = `${schedule.prompt}\n\nScheduled for ${whenText}`
    const ok = await pushNtfy(topic, schedule.label, body, 'high', {
      source: schedule.label,
      kind: 'reminder'
    })
    this.receipt(
      schedule.id,
      ok ? 'clean' : 'error',
      ok ? `ntfy delivered to ${topic}` : `ntfy push FAILED to ${topic}`
    )
  }
}