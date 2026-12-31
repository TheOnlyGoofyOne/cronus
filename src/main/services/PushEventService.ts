import { join } from 'path'
import { dataHome } from './dataPaths'
import { DEFAULT_NTFY_TOPIC } from '@shared/types'
import type { PushEventMeta, PushFireMeta } from '@shared/types'

/**
 * CRN-22 — Cronus owns the clock. Native push events: five-field cron,
 * 30s heartbeat, deduped fires, honest receipts. No hha-schedule, no
 * containers — the orchestrator owns the schedule now (Alan's ruling
 * 2026-12-30: cutover, not kill-first; no blackout).
 */

interface SqliteDatabase {
  exec(sql: string): void
  close(): void
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
    get(...params: unknown[]): unknown
  }
}

/** what a fired event does — background generates+pushes, chat joins the chat path */
export type PushEventMode = 'background' | 'chat'

export interface PushEventInput {
  name: string
  cron: string
  enabled?: boolean
  mode?: PushEventMode
  ntfyTopic?: string
  title?: string
  priority?: string
  spec?: string
  prompt?: string
}

/** handlers injected at startup (index.ts) — breaks the cycle with BriefService
 *  the same way scheduler.wire does */
export interface PushEventHandlers {
  /** background mode: build the brief, log it to disk, push it. */
  background: (
    event: PushEventMeta
  ) => Promise<{ status: 'clean' | 'error'; detail: string | null; briefPath: string | null }>
  /** chat mode: hand the event's prompt to the normal chat path */
  chat: (event: PushEventMeta) => void
}

// ── the cron: a minimal five-field parser (minute hour dom month dow) ─────
// The house box runs one timezone (America/New_York, the system default), so
// evaluation is in system local time; the tz column rides along for the day
// a second timezone ever matters. Field syntax: *, n, a-b, */n, a-b/n, and
// comma lists of those. POSIX OR-semantics when both day fields are
// restricted (Vixie cron). 7 is Sunday, same as 0.

interface Field {
  values: Set<number>
  all: boolean
}

function parseField(field: string, min: number, max: number): Field {
  const values = new Set<number>()
  if (field === '*') {
    // populate the full range — the matchers check values.has(), so '*' must
    // carry every value, not an empty set with an ignored 'all' flag
    for (let v = min; v <= max; v++) values.add(v)
    return { values, all: true }
  }
  for (const part of field.split(',')) {
    const slash = part.indexOf('/')
    const range = slash === -1 ? part : part.slice(0, slash)
    const stepStr = slash === -1 ? undefined : part.slice(slash + 1)
    const step = stepStr ? parseInt(stepStr, 10) : 1
    if (!step || step < 1 || Number.isNaN(step)) throw new Error(`bad cron step in "${field}"`)
    let lo: number
    let hi: number
    if (range === '*') {
      lo = min
      hi = max
    } else if (range.includes('-')) {
      const [a, b] = range.split('-').map((x) => parseInt(x, 10))
      lo = a
      hi = b
    } else {
      lo = parseInt(range, 10)
      hi = stepStr ? max : lo
    }
    if (Number.isNaN(lo) || Number.isNaN(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`bad cron field "${field}"`)
    }
    for (let v = lo; v <= hi; v += step) values.add(v)
  }
  if (values.size === 0) throw new Error(`empty cron field "${field}"`)
  return { values, all: false }
}

interface CronSpec {
  minute: Field
  hour: Field
  /** null = unrestricted (*) — see the OR rule in dayMatches */
  dom: Field | null
  month: Field
  dow: Field | null
}

export function parseCron(cron: string): CronSpec {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error(`cron must have 5 fields: "${cron}"`)
  const [mi, h, dom, mo, dow] = parts
  let dowField: Field | null = null
  if (dow !== '*') {
    const parsed = parseField(dow, 0, 7)
    const values = new Set(parsed.values)
    if (values.has(7)) {
      values.delete(7)
      values.add(0)
    }
    dowField = { values, all: false }
  }
  return {
    minute: parseField(mi, 0, 59),
    hour: parseField(h, 0, 23),
    dom: dom === '*' ? null : parseField(dom, 1, 31),
    month: parseField(mo, 1, 12),
    dow: dowField
  }
}

/**
 * CRN-30 battery catch: the fire dedupe is by DATE (last_fired_date), which
 * is right for daily events but kills any cron that fires more than once a
 * day — an every-5-minutes watchdog would fire once and stay muted all day. A cron fires
 * multiple times per day when its minute or hour field carries more than
 * one value. For those, next_fire_at advancing past `now` after every fire
 * is the dedupe (the same slot can never come due twice); the date check is
 * skipped.
 */
function firesMultipleTimesPerDay(spec: CronSpec): boolean {
  return spec.minute.values.size > 1 || spec.hour.values.size > 1
}

function dayMatches(spec: CronSpec, d: Date): boolean {
  if (!spec.month.values.has(d.getMonth() + 1)) return false
  const domHit = spec.dom === null || spec.dom.values.has(d.getDate())
  const dowHit = spec.dow === null || spec.dow.values.has(d.getDay())
  // Vixie rule: both restricted -> OR; one restricted -> that one; neither -> true
  if (spec.dom !== null && spec.dow !== null) return domHit || dowHit
  return domHit && dowHit
}

export function cronMatches(spec: CronSpec, d: Date): boolean {
  return (
    dayMatches(spec, d) &&
    spec.hour.values.has(d.getHours()) &&
    spec.minute.values.has(d.getMinutes())
  )
}

/** the next instant strictly after `from` that the cron matches; null past 400 days */
export function cronNext(spec: CronSpec, from: Date): Date | null {
  const cursor = new Date(from)
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  const hours = [...spec.hour.values].sort((a, b) => a - b)
  const minutes = [...spec.minute.values].sort((a, b) => a - b)
  for (let dayOffset = 0; dayOffset <= 400; dayOffset++) {
    const day = new Date(cursor)
    day.setDate(day.getDate() + dayOffset)
    if (!dayMatches(spec, day)) continue
    for (const h of hours) {
      for (const m of minutes) {
        const candidate = new Date(day)
        candidate.setHours(h, m, 0, 0)
        if (candidate.getTime() > from.getTime()) return candidate
      }
    }
  }
  return null
}

/** the latest matching instant strictly before `from` — used for the honest
 *  missed-while-dead note at boot */
function cronPrev(spec: CronSpec, from: Date): Date | null {
  const cursor = new Date(from)
  cursor.setSeconds(0, 0)
  const hours = [...spec.hour.values].sort((a, b) => b - a)
  const minutes = [...spec.minute.values].sort((a, b) => b - a)
  for (let dayOffset = 0; dayOffset <= 400; dayOffset++) {
    const day = new Date(cursor)
    day.setDate(day.getDate() - dayOffset)
    if (!dayMatches(spec, day)) continue
    for (const h of hours) {
      for (const m of minutes) {
        const candidate = new Date(day)
        candidate.setHours(h, m, 0, 0)
        if (candidate.getTime() < from.getTime()) return candidate
      }
    }
  }
  return null
}

const HEARTBEAT_MS = 30_000

function toIso(d: Date): string {
  return d.toISOString()
}

/** local YYYY-MM-DD — the dedupe key is the fire DATE, not the instant */
export function dateKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export class PushEventService {
  private db: SqliteDatabase | null = null
  private timer: NodeJS.Timeout | null = null
  private handlers: PushEventHandlers | null = null

  /** handler injection at startup — the scheduler.wire pattern */
  wire(handlers: PushEventHandlers): void {
    this.handlers = handlers
  }

  async init(): Promise<void> {
    const dir = dataHome()
    try {
      const sqlite = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (path: string) => SqliteDatabase
      }
      this.db = new sqlite.DatabaseSync(join(dir, 'cronus-schedules.db'))
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS push_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          cron TEXT NOT NULL,
          tz TEXT NOT NULL DEFAULT 'America/New_York',
          enabled INTEGER NOT NULL DEFAULT 1,
          mode TEXT NOT NULL DEFAULT 'background',
          ntfy_topic TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          priority TEXT NOT NULL DEFAULT 'default',
          spec TEXT NOT NULL DEFAULT '',
          prompt TEXT NOT NULL DEFAULT '',
          last_fired_date TEXT,
          next_fire_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_fires (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id INTEGER NOT NULL,
          event_name TEXT NOT NULL,
          fired_at TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT,
          brief_path TEXT
        );
      `)
      this.seedMb1()
      this.seedSleep()
      this.seedMonitor()
      this.recomputeAll()
      this.timer = setInterval(() => this.heartbeat(), HEARTBEAT_MS)
      console.log('[push] node:sqlite active — the clock is native')
    } catch (err) {
      console.warn('[push] node:sqlite unavailable, push events dormant:', err)
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.db?.close()
    this.db = null
  }

  /**
   * CRN-22 seed: the flagship MB-1 morning brief — born as a row, editable
   * like any other. Idempotent: only when the table is completely empty.
   */
  private seedMb1(): void {
    if (!this.db) return
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM push_events').get() as {
      n: number | bigint
    }
    if (Number(row.n) > 0) return
    this.db
      .prepare(
        `INSERT INTO push_events (name, cron, tz, enabled, mode, ntfy_topic, title, priority, spec, prompt, created_at)
         VALUES (?, ?, ?, 1, 'background', ?, ?, 'high', 'mb1', '', ?)`
      )
      .run(
        'Morning brief',
        '0 7 * * *',
        'America/New_York',
        DEFAULT_NTFY_TOPIC,
        'Daily morning brief',
        toIso(new Date())
      )
    console.log('[push] seeded MB-1 morning brief (07:00 daily)')
  }

  /**
   * CRN-29 seed: the nightly memory sleep job (05:00, Alan's locked hour).
   * Idempotent by spec — a second seed never lands, and the row is editable
   * like any other on the Settings automation page. No ntfy topic: the job
   * is silent until the morning brief carries its learnings line.
   */
  private seedSleep(): void {
    if (!this.db) return
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM push_events WHERE spec = 'memorysleep'`)
      .get() as { n: number | bigint }
    if (Number(row.n) > 0) return
    this.db
      .prepare(
        `INSERT INTO push_events (name, cron, tz, enabled, mode, ntfy_topic, title, priority, spec, prompt, created_at)
         VALUES (?, ?, ?, 1, 'background', '', ?, 'low', 'memorysleep', '', ?)`
      )
      .run('Memory sleep job', '0 5 * * *', 'America/New_York', 'Nightly memory digest', toIso(new Date()))
    console.log('[push] seeded memory sleep job (05:00 daily)')
  }

  /**
   * CRN-30 seed: the health watchdog — a 5-minute probe cycle on the same
   * clock. Idempotent by spec. No ntfy topic on the row: the watchdog
   * service pushes its OWN transition alerts (one per outage, one recovery
   * line) through the shared door, so a disabled topic never silences them.
   */
  private seedMonitor(): void {
    if (!this.db) return
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM push_events WHERE spec = 'monitor'`)
      .get() as { n: number | bigint }
    if (Number(row.n) > 0) return
    this.db
      .prepare(
        `INSERT INTO push_events (name, cron, tz, enabled, mode, ntfy_topic, title, priority, spec, prompt, created_at)
         VALUES (?, ?, ?, 1, 'background', '', ?, 'low', 'monitor', '', ?)`
      )
      .run('Health watchdog', '*/5 * * * *', 'America/New_York', 'Monitor cycle', toIso(new Date()))
    console.log('[push] seeded health watchdog (every 5 minutes)')
  }

  /**
   * Boot pass: recompute next_fire_at for every event. A daily event whose
   * slot passed while the app was dead is SKIPPED to the next occurrence —
   * Alan's ruling 2026-12-30: Cronus is expected to be running all the
   * time, no catch-up fires; the miss is logged, not replayed. The dedupe
   * key is the fire DATE (last_fired_date), so a restart at 7:01 never
   * double-fires.
   */
  private recomputeAll(): void {
    if (!this.db) return
    const rows = this.db.prepare('SELECT * FROM push_events').all() as Record<string, unknown>[]
    const now = new Date()
    const today = dateKey(now)
    for (const r of rows) {
      const id = Number(r.id)
      let spec: CronSpec
      try {
        spec = parseCron(String(r.cron))
      } catch (err) {
        console.warn(`[push] event ${id} has bad cron "${String(r.cron)}" — skipped:`, err)
        continue
      }
      const prev = cronPrev(spec, now)
      const lastFired = r.last_fired_date ? String(r.last_fired_date) : null
      // multi-fire crons have no single "today's slot" to miss — their
      // next_fire_at always rides ahead of now, so the miss log is daily-only
      if (
        !firesMultipleTimesPerDay(spec) &&
        prev &&
        dateKey(prev) === today &&
        lastFired !== today
      ) {
        console.log(
          `[push] missed today's "${String(r.name)}" slot while the app was down — skipped per ruling (no catch-up fire)`
        )
      }
      const next = cronNext(spec, now)
      this.db
        .prepare('UPDATE push_events SET next_fire_at = ? WHERE id = ?')
        .run(next ? toIso(next) : null, id)
    }
  }

  private heartbeat(): void {
    if (!this.db) return
    const today = dateKey(new Date())
    const due = this.db
      .prepare(
        'SELECT * FROM push_events WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at ASC'
      )
      .all(toIso(new Date())) as Record<string, unknown>[]
    for (const r of due) {
      const ev = this.toEvent(r)
      // dedupe: daily events fire once per date; multi-fire crons (the
      // watchdog's every-5-minutes cycle) are deduped by next_fire_at riding
      // ahead of now
      if (ev.lastFiredDate === today) {
        let multi = false
        try {
          multi = firesMultipleTimesPerDay(parseCron(ev.cron))
        } catch {
          /* bad cron — not due anyway (next_fire_at stale) */
        }
        if (!multi) continue
      }
      void this.fireEvent(ev)
    }
  }

  /**
   * Fire: receipt FIRST (the scheduler's lesson — write before the handler so
   * a handler failure never leaves the row due and re-firing), then dispatch.
   */
  private async fireEvent(ev: PushEventMeta): Promise<void> {
    if (!this.db || !this.handlers) return
    const now = new Date()
    let nextIso: string | null = null
    try {
      const next = cronNext(parseCron(ev.cron), now)
      nextIso = next ? toIso(next) : null
    } catch {
      /* bad cron — leave next_fire_at stale; the Settings page shows it */
    }
    this.db
      .prepare('UPDATE push_events SET last_fired_date = ?, next_fire_at = ? WHERE id = ?')
      .run(dateKey(now), nextIso, ev.id)
    const ins = this.db
      .prepare(
        `INSERT INTO push_fires (event_id, event_name, fired_at, status, detail, brief_path)
         VALUES (?, ?, ?, 'dispatched', NULL, NULL)`
      )
      .run(ev.id, ev.name, toIso(now)) as { lastInsertRowid: number | bigint }
    const fireId = Number(ins.lastInsertRowid)
    try {
      if (ev.mode === 'chat') {
        this.handlers.chat(ev)
        this.closeReceipt(fireId, 'clean', 'dispatched to the chat path', null)
      } else {
        const result = await this.handlers.background(ev)
        this.closeReceipt(fireId, result.status, result.detail, result.briefPath)
      }
    } catch (err) {
      this.closeReceipt(fireId, 'error', String(err), null)
      console.error(`[push] event "${ev.name}" failed:`, err)
    }
  }

  private closeReceipt(
    fireId: number,
    status: 'clean' | 'error',
    detail: string | null,
    briefPath: string | null
  ): void {
    if (!this.db) return
    this.db
      .prepare('UPDATE push_fires SET status = ?, detail = ?, brief_path = ? WHERE id = ?')
      .run(status, detail, briefPath, fireId)
  }

  // ── CRUD (the Settings page is the only door) ──

  list(): PushEventMeta[] {
    if (!this.db) return []
    const rows = this.db
      .prepare('SELECT * FROM push_events ORDER BY enabled DESC, next_fire_at ASC')
      .all() as Record<string, unknown>[]
    return rows.map((r) => this.toEvent(r))
  }

  /**
   * CRN-30: the watchdog fires every 5 minutes — 288 receipt rows a day
   * would drown the log. Keep only the newest `keep` watchdog fires; every
   * other event's receipts are untouched.
   */
  pruneMonitorFires(keep = 50): void {
    if (!this.db) return
    this.db
      .prepare(
        `DELETE FROM push_fires
         WHERE event_id IN (SELECT id FROM push_events WHERE spec = 'monitor')
           AND id NOT IN (
             SELECT id FROM push_fires
             WHERE event_id IN (SELECT id FROM push_events WHERE spec = 'monitor')
             ORDER BY id DESC LIMIT ?
           )`
      )
      .run(keep)
  }

  fires(limit = 20): PushFireMeta[] {
    if (!this.db) return []
    const rows = this.db
      .prepare('SELECT * FROM push_fires ORDER BY id DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[]
    return rows.map((r) => ({
      id: Number(r.id),
      eventId: Number(r.event_id),
      eventName: String(r.event_name),
      firedAt: String(r.fired_at),
      status: String(r.status) as PushFireMeta['status'],
      detail: r.detail ? String(r.detail) : null,
      briefPath: r.brief_path ? String(r.brief_path) : null
    }))
  }

  add(input: PushEventInput): number {
    if (!this.db) throw new Error('push events are dormant (no database)')
    const name = String(input.name ?? '').trim()
    if (!name) throw new Error('every push event needs a name')
    const spec = parseCron(String(input.cron ?? '')) // throws on a bad cron — the UI shows it
    const now = new Date()
    const next = cronNext(spec, now)
    const mode: PushEventMode = input.mode === 'chat' ? 'chat' : 'background'
    const r = this.db
      .prepare(
        `INSERT INTO push_events (name, cron, tz, enabled, mode, ntfy_topic, title, priority, spec, prompt, next_fire_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        name,
        String(input.cron).trim(),
        'America/New_York',
        input.enabled === false ? 0 : 1,
        mode,
        String(input.ntfyTopic ?? '').trim(),
        String(input.title ?? '').trim() || name,
        String(input.priority ?? 'default').trim() || 'default',
        String(input.spec ?? '').trim(),
        String(input.prompt ?? ''),
        next ? toIso(next) : null,
        toIso(now)
      ) as { lastInsertRowid: number | bigint }
    return Number(r.lastInsertRowid)
  }

  update(id: number, patch: Partial<PushEventInput>): boolean {
    if (!this.db) return false
    const sets: string[] = []
    const params: unknown[] = []
    const col = (field: string, value: unknown): void => {
      sets.push(`${field} = ?`)
      params.push(value)
    }
    if (patch.name !== undefined) {
      const name = String(patch.name).trim()
      if (!name) throw new Error('every push event needs a name')
      col('name', name)
    }
    if (patch.cron !== undefined) {
      const cron = String(patch.cron).trim()
      parseCron(cron) // validate before touching the row
      col('cron', cron)
      let next: Date | null = null
      try {
        next = cronNext(parseCron(cron), new Date())
      } catch {
        /* unreachable — validated above */
      }
      col('next_fire_at', next ? toIso(next) : null)
    }
    if (patch.enabled !== undefined) col('enabled', patch.enabled ? 1 : 0)
    if (patch.mode !== undefined) col('mode', patch.mode === 'chat' ? 'chat' : 'background')
    if (patch.ntfyTopic !== undefined) col('ntfy_topic', String(patch.ntfyTopic).trim())
    if (patch.title !== undefined) col('title', String(patch.title).trim())
    if (patch.priority !== undefined) col('priority', String(patch.priority).trim() || 'default')
    if (patch.spec !== undefined) col('spec', String(patch.spec).trim())
    if (patch.prompt !== undefined) col('prompt', String(patch.prompt))
    if (sets.length === 0) return true
    params.push(id)
    const r = this.db
      .prepare(`UPDATE push_events SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params) as { changes: number | bigint }
    return Number(r.changes) > 0
  }

  remove(id: number): boolean {
    if (!this.db) return false
    const r = this.db.prepare('DELETE FROM push_events WHERE id = ?').run(id) as {
      changes: number | bigint
    }
    return Number(r.changes) > 0
  }

  private toEvent(r: Record<string, unknown>): PushEventMeta {
    return {
      id: Number(r.id),
      name: String(r.name),
      cron: String(r.cron),
      tz: String(r.tz),
      enabled: Number(r.enabled) === 1,
      mode: (String(r.mode) === 'chat' ? 'chat' : 'background') as PushEventMeta['mode'],
      ntfyTopic: String(r.ntfy_topic ?? ''),
      title: String(r.title ?? ''),
      priority: String(r.priority ?? 'default'),
      spec: String(r.spec ?? ''),
      prompt: String(r.prompt ?? ''),
      lastFiredDate: r.last_fired_date ? String(r.last_fired_date) : null,
      nextFireAt: r.next_fire_at ? String(r.next_fire_at) : null,
      createdAt: String(r.created_at)
    }
  }
}