import { execFile } from 'node:child_process'
import { join } from 'path'
import { dataHome } from './dataPaths'
import { DEFAULT_NTFY_TOPIC, type MonitorWatcher } from '@shared/types'
import { pushNtfy } from './ntfyPush'
import { decide, FRESH_MEMORY, type PolicyMemory } from './alertPolicy'
import { logNotification, type NotificationKind } from './notificationCache'

/**
 * CRN-30 — ONE probe source, three faces: the front-page monitor card, the
 * watchdog cron (5-min push_event, spec 'monitor'), and the brief's health
 * line (BriefService reads run()). Extracted from BriefService.healthLeg,
 * whose old content (gate, Ollama brain) is out of scope per Alan's rulings
 * 2026-12-31: we watch only what belongs to Cronus.
 *
 * Rulings baked in:
 *  - UE5 is NEVER watched (idle absence is expected, not a fault).
 *  - Basalt :8080/health is SERVER liveness only — loaded:false is not a
 *    fault and never turns the tile yellow (VRAM law: probes are read-only,
 *    never a generate call that could load a model).
 *  - Kokoro down is YELLOW, not red — the SAPI fallback exists.
 *  - Alert policy (CRN-41 rebuild): the PURE alertPolicy decides. First red
 *    is a silent blip; second red triggers research (re-probe at the push
 *    leash) before any alert; confirmed outages alert once, never re-alert
 *    while down; recoveries push only after a CONFIRMED outage; flaps are
 *    cache-only. The ntfy door watcher is special: a confirmed door outage
 *    cannot push through itself — the alert is QUEUED and flushed as one
 *    honest summary line on recovery. The first cycle seeds the baseline
 *    WITHOUT alerting.
 *  - V1 = observe + alert only. Auto-heal/revive is V2, PARKED (Alan: "I'm
 *    not ready yet, still watching all the services in my head").
 */

export interface HealthProbeDeps {
  /** live MCP roster — the service skips unreal-mcp itself */
  mcpPeers: () => Array<{
    id: string
    name?: string
    status: string
    error?: string
    toolCount?: number
  }>
  /** baseUrl of the seeded Kokoro custom TTS engine, or null if none */
  kokoroUrl: () => string | null
  /** ISO fired_at of the newest watchdog fire, or null when unwatched */
  latestMonitorFireIso: () => string | null
}

interface SqliteDatabase {
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    get(...params: unknown[]): unknown
  }
  close(): void
}

type State = MonitorWatcher['state']

/** same rule as BriefService.pingUrl — a 404 still means the door answered */
async function pingUrl(url: string, timeoutMs = 2500): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok || res.status < 500
  } catch {
    return false
  }
}

/** docker daemon liveness — the only probe that spawns a process; 8s leash */
function dockerServerVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'docker',
      ['info', '--format', '{{.ServerVersion}}'],
      { timeout: 8000, windowsHide: true },
      (err, stdout) => resolve(err ? null : String(stdout).trim() || 'answers')
    )
  })
}

/** the two organs that must open clean: memory + schedules */
async function probeDatabases(): Promise<{ ok: boolean; detail: string }> {
  const dir = dataHome()
  const names = ['cronus-memory.db', 'cronus-schedules.db']
  const bad: string[] = []
  let sqlite: { DatabaseSync: new (p: string) => SqliteDatabase }
  try {
    sqlite = (await import('node:sqlite')) as unknown as {
      DatabaseSync: new (p: string) => SqliteDatabase
    }
  } catch {
    return { ok: false, detail: 'node:sqlite unavailable — databases unprobed' }
  }
  for (const n of names) {
    try {
      const db = new sqlite.DatabaseSync(join(dir, n))
      db.prepare('SELECT 1').get()
      db.close()
    } catch {
      bad.push(n)
    }
  }
  return bad.length
    ? { ok: false, detail: `would not open: ${bad.join(', ')}` }
    : { ok: true, detail: 'memory and schedules open clean' }
}

function minutesAgo(iso: string): number {
  return Math.round((Date.now() - new Date(iso).getTime()) / 60_000)
}

export class HealthProbeService {
  private watched: MonitorWatcher[] = []
  private lastStates = new Map<string, State>()
  private changeAt = new Map<string, string>()
  private seeded = false
  // CRN-41 policy state (per watcher, across ticks)
  private policyMem = new Map<string, PolicyMemory>()
  private firstRedAt = new Map<string, string>()
  // door queue: alerts held while the ntfy door itself is confirmed down
  private queuedAlerts: Array<{ title: string; body: string; firedAt: string }> = []
  private door = { blips: 0, confirmed: false, since: null as string | null }

  constructor(private deps: HealthProbeDeps) {}

  /** the card door — latest results, copies so the renderer never mutates */
  status(): MonitorWatcher[] {
    return this.watched.map((w) => ({ ...w }))
  }

  /** run every watcher now; records state changes for lastChange + alerts */
  async run(): Promise<MonitorWatcher[]> {
    const probed = await this.probeAll()
    const now = new Date().toISOString()
    for (const w of probed) {
      const prev = this.lastStates.get(w.id)
      if (prev === undefined || prev !== w.state) this.changeAt.set(w.id, now)
      this.lastStates.set(w.id, w.state)
    }
    this.watched = probed.map((w) => ({ ...w, lastChange: this.changeAt.get(w.id) ?? null }))
    return this.status()
  }

  /**
   * The watchdog tick (push_event spec 'monitor'). Rebuilt around the PURE
   * alertPolicy (CRN-41): silent blip on first red, research (re-probe at
   * the push leash) on second red BEFORE any alert, one alert per confirmed
   * outage, flaps cache-only, recovery pushes only after a confirmed
   * outage. run()/the monitor card stay RAW observation (V1 = observe: the
   * card shows what probes see); the policy gates only the PHONE. The very
   * first cycle seeds the baseline WITHOUT alerting.
   */
  async watchdogTick(): Promise<string> {
    const before = new Map(this.watched.map((w) => [w.id, w.state]))
    const first = !this.seeded
    const watchers = await this.run()
    this.seeded = true
    if (first) {
      const reds = watchers.filter((w) => w.state === 'red').length
      return `baseline seeded — ${watchers.length} watchers, ${reds} red at boot (no alert on baseline)`
    }
    const notes: string[] = []
    for (const w of watchers) {
      const prev = before.get(w.id)
      const mem = this.policyMem.get(w.id) ?? FRESH_MEMORY
      let result = decide({
        id: w.id,
        prevState: prev,
        currState: w.state,
        seedTick: false,
        memory: mem
      })
      if (result.action === 'investigate') {
        // research before notifying (Alan: "on the second one we notify
        // and research") — re-probe at the push leash before any alert
        const up = await this.reprobe(w)
        result = decide({
          id: w.id,
          prevState: prev,
          currState: w.state,
          seedTick: false,
          memory: mem,
          investigateOutcome: up ? 'up' : 'down'
        })
      }
      this.policyMem.set(w.id, result.next)

      switch (result.action) {
        case 'blip': {
          this.firstRedAt.set(w.id, this.firstRedAt.get(w.id) ?? new Date().toISOString())
          if (w.id === 'ntfy') {
            this.door.blips += 1
            if (!this.door.since) this.door.since = new Date().toISOString()
          }
          await this.cacheNote('blip', w)
          notes.push(`${w.label} blip (cache-only — phone stays quiet)`)
          break
        }
        case 'flap': {
          this.firstRedAt.delete(w.id)
          if (w.id === 'ntfy') this.door = { blips: 0, confirmed: false, since: null }
          await this.cacheNote(
            'flap',
            w,
            null,
            undefined,
            `research found ${w.label} answering — flap, no alert`
          )
          notes.push(`${w.label} flapped — research found it up (cache-only)`)
          break
        }
        case 'alert': {
          const probes = result.next.redStreak + 1 // +1 = the research re-probe
          const mins = this.minutesSince(w.id)
          const title = `Cronus monitor: ${w.label} down`
          const body =
            `The orchestrator's watchdog found ${w.label} unreachable across ${probes} probes ` +
            `over ${mins} minutes — ${w.detail}. One alert per outage; the recovery line follows.`
          if (w.id === 'ntfy') {
            // the door is the down door — it cannot carry its own alert
            this.queuedAlerts.push({ title, body, firedAt: new Date().toISOString() })
            this.door.confirmed = true
            await this.cacheNote(
              'queued',
              w,
              null,
              title,
              `${body} [QUEUED — the door is the down door]`
            )
            notes.push(
              `${w.label} CONFIRMED down — alert queued (cannot push through the down door)`
            )
          } else {
            const ok = await pushNtfy(DEFAULT_NTFY_TOPIC, title, body, 'high', {
              source: w.id,
              kind: 'alert'
            })
            notes.push(
              `${w.label} CONFIRMED down across ${probes} probes over ${mins} min` +
                `${ok ? ' (alert sent)' : ' (alert push FAILED)'}`
            )
          }
          break
        }
        case 'steady':
          // confirmed outage, still down — the one-alert-per-outage law holds
          notes.push(`${w.label} still down (confirmed) — no re-alert`)
          break
        case 'recover': {
          const ok = await pushNtfy(
            DEFAULT_NTFY_TOPIC,
            `Cronus monitor: ${w.label} back up`,
            `${w.label} recovered — ${w.detail}.`,
            'default',
            { source: w.id, kind: 'recovery' }
          )
          notes.push(`${w.label} recovered${ok ? ' (notice sent)' : ' (notice push FAILED)'}`)
          if (w.id === 'ntfy') await this.flushDoorQueue()
          this.firstRedAt.delete(w.id)
          if (w.id === 'ntfy') this.door = { blips: 0, confirmed: false, since: null }
          break
        }
        case 'recover-silent': {
          // green after a flap — never generates a notification (Alan's ruling)
          this.firstRedAt.delete(w.id)
          if (w.id === 'ntfy') this.door = { blips: 0, confirmed: false, since: null }
          await this.cacheNote(
            'flap',
            w,
            null,
            undefined,
            `${w.label} recovered from a flap — silent by ruling`
          )
          notes.push(`${w.label} recovered from a flap (silent — no push)`)
          break
        }
        case 'yellow-move':
          // yellow moves are noted in the receipt, never pushed (fallbacks exist)
          notes.push(`${w.label} moved ${prev} to ${w.state}`)
          break
        default:
          break // seed / hold — nothing to say
      }
    }
    if (notes.length) return notes.join('; ')
    // no transitions this cycle — but never say "nominal" while something
    // is still not green; the receipt must tell the truth every fire
    const bad = watchers.filter((w) => w.state !== 'green')
    return bad.length
      ? `steady — still ${bad.map((w) => `${w.label} ${w.state}`).join(', ')}`
      : `all ${watchers.length} watchers nominal`
  }

  /** cache-only record (blips, flaps, queued alerts, silent recoveries) */
  private async cacheNote(
    kind: NotificationKind,
    w: MonitorWatcher,
    delivered: boolean | null = null,
    title?: string,
    body?: string
  ): Promise<void> {
    await logNotification({
      firedAt: new Date().toISOString(),
      kind,
      topic: DEFAULT_NTFY_TOPIC,
      title: title ?? `Cronus monitor: ${w.label}`,
      body: body ?? w.detail,
      priority: 'default',
      delivered,
      source: w.id
    })
  }

  private minutesSince(id: string): number {
    const iso = this.firstRedAt.get(id)
    if (!iso) return 0
    return Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60_000))
  }

  /**
   * Door queue flush: ONE honest summary line when the door answers again —
   * "door was down 00:50-06:25 (3 blips, 1 confirmed); queued alerts held:
   * ...". Every held alert is also cache-logged as 'flush'.
   */
  private async flushDoorQueue(): Promise<void> {
    if (!this.queuedAlerts.length) return
    const since = this.door.since
      ? new Date(this.door.since).toTimeString().slice(0, 5)
      : 'earlier'
    const now = new Date().toTimeString().slice(0, 5)
    const titles = this.queuedAlerts
      .map((q) => q.title.replace('Cronus monitor: ', ''))
      .join(', ')
    const body =
      `Door was down ${since}-${now} (${this.door.blips} blips` +
      `${this.door.confirmed ? ', 1 confirmed' : ''}); queued alerts held: ${titles}.`
    const ok = await pushNtfy(
      DEFAULT_NTFY_TOPIC,
      'Cronus monitor: queued alerts delivered',
      body,
      'high',
      { source: 'ntfy', kind: 'flush' }
    )
    for (const q of this.queuedAlerts) {
      await logNotification({
        firedAt: q.firedAt,
        kind: 'flush',
        topic: DEFAULT_NTFY_TOPIC,
        title: q.title,
        body: q.body,
        priority: 'high',
        delivered: ok,
        source: 'ntfy'
      })
    }
    this.queuedAlerts = []
  }

  /**
   * Research re-probe (CRN-41): URL watchers get the push leash (8s) twice
   * — a slow answer that would sail through the 8s push door is not a down
   * door (the proven root cause of the false "ntfy door down" alerts);
   * local watchers re-probe once. Returns true = answering.
   */
  private async reprobe(w: MonitorWatcher): Promise<boolean> {
    if (w.id.startsWith('mcp-')) {
      const peer = this.deps.mcpPeers().find((p) => p.id === w.id.slice(4))
      return peer?.status === 'connected'
    }
    const url = this.reprobeUrl(w.id)
    if (url) {
      if (await pingUrl(url, 8000)) return true
      return await pingUrl(url, 8000)
    }
    switch (w.id) {
      case 'basalt':
        return (await this.probeBasalt()).state === 'green'
      case 'docker':
        return (await dockerServerVersion()) !== null
      case 'databases':
        return (await probeDatabases()).ok
      case 'kokoro': {
        const base = this.deps.kokoroUrl()
        return base ? await pingUrl(`${base.replace(/\/+$/, '')}/v1/models`, 8000) : false
      }
      case 'clock': {
        const iso = this.deps.latestMonitorFireIso()
        return iso !== null && minutesAgo(iso) < 10
      }
      default:
        return false
    }
  }

  private reprobeUrl(id: string): string | null {
    switch (id) {
      case 'cohere':
        return 'http://127.0.0.1:8902/health'
      case 'pocket':
        return 'http://127.0.0.1:8094/'
      case 'portal':
        return 'http://127.0.0.1:8877/'
      case 'ntfy':
        return 'https://ntfy.sh/'
      default:
        return null
    }
  }

  // ── the watchers ──

  private async probeAll(): Promise<MonitorWatcher[]> {
    const out: MonitorWatcher[] = []

    // MCP peers — one tile each; UE5 is never watched (Alan's ruling: it is
    // only ever active while we're using it, so idle absence is not a fault).
    for (const p of this.deps.mcpPeers()) {
      if (p.id === 'unreal-mcp') continue
      const connected = p.status === 'connected'
      out.push({
        id: `mcp-${p.id}`,
        label: `MCP ${p.name || p.id}`,
        state: connected ? 'green' : 'red',
        detail: connected
          ? `${p.toolCount ?? 0} tools registered`
          : p.error || `peer ${p.status}`,
        lastChange: null
      })
    }

    const [basalt, docker, cohere, pocket, kokoro, portal, dbs, ntfy] = await Promise.all([
      this.probeBasalt(),
      dockerServerVersion(),
      pingUrl('http://127.0.0.1:8902/health'),
      pingUrl('http://127.0.0.1:8094/'),
      this.probeKokoro(),
      pingUrl('http://127.0.0.1:8877/'),
      probeDatabases(),
      pingUrl('https://ntfy.sh/')
    ])

    out.push(basalt)
    out.push({
      id: 'docker',
      label: 'Docker daemon',
      state: docker ? 'green' : 'red',
      detail: docker ? `daemon answers — server ${docker}` : 'daemon did not answer',
      lastChange: null
    })
    out.push({
      id: 'cohere',
      label: 'Cohere Nano',
      state: cohere ? 'green' : 'red',
      detail: cohere ? 'voice in — healthy' : 'unreachable at :8902',
      lastChange: null
    })
    out.push({
      id: 'pocket',
      label: 'Pocket TTS',
      state: pocket ? 'green' : 'red',
      detail: pocket ? 'voice out — answering' : 'unreachable at :8094',
      lastChange: null
    })
    out.push(kokoro)
    out.push({
      id: 'portal',
      label: 'Portal',
      state: portal ? 'green' : 'red',
      detail: portal ? 'phone door answering' : 'unreachable at :8877',
      lastChange: null
    })
    out.push({
      id: 'databases',
      label: 'Databases',
      state: dbs.ok ? 'green' : 'red',
      detail: dbs.detail,
      lastChange: null
    })
    out.push(this.probeClock())
    out.push({
      id: 'ntfy',
      label: 'ntfy door',
      state: ntfy ? 'green' : 'red',
      detail: ntfy ? 'alert door reachable' : 'unreachable — alerts would not land',
      lastChange: null
    })
    return out
  }

  /** Basalt :8080 — SERVER liveness only. loaded:false is never a fault. */
  private async probeBasalt(): Promise<MonitorWatcher> {
    const dead: MonitorWatcher = {
      id: 'basalt',
      label: 'Brain server',
      state: 'red',
      detail: 'unreachable at :8080',
      lastChange: null
    }
    try {
      const r = await fetch('http://127.0.0.1:8080/health', {
        signal: AbortSignal.timeout(2500)
      })
      if (!(r.ok || r.status < 500)) return dead
      let loaded = false
      try {
        const b = (await r.json()) as { loaded?: boolean }
        loaded = !!b.loaded
      } catch {
        /* unparseable body still means the door answered */
      }
      return {
        id: 'basalt',
        label: 'Brain server',
        state: 'green',
        detail: loaded ? 'server up, model resident' : 'server up, model loads on demand',
        lastChange: null
      }
    } catch {
      return dead
    }
  }

  /** Kokoro in-Cronus (:8002) — down is YELLOW: the SAPI fallback exists. */
  private async probeKokoro(): Promise<MonitorWatcher> {
    const base = this.deps.kokoroUrl()
    if (!base) {
      return {
        id: 'kokoro',
        label: 'Kokoro',
        state: 'yellow',
        detail: 'no Kokoro engine configured — SAPI is the mouth',
        lastChange: null
      }
    }
    const up = await pingUrl(`${base.replace(/\/+$/, '')}/v1/models`)
    return {
      id: 'kokoro',
      label: 'Kokoro',
      state: up ? 'green' : 'yellow',
      detail: up ? 'fast CPU mouth answering' : 'down — SAPI fallback carries the mouth',
      lastChange: null
    }
  }

  /**
   * The native clock watches itself: age of the newest watchdog fire.
   * Under 10 min green, under 20 yellow, older red. No fire row at all
   * (event removed/disabled) is yellow — the clock is simply unwatched.
   */
  private probeClock(): MonitorWatcher {
    const iso = this.deps.latestMonitorFireIso()
    if (!iso) {
      return {
        id: 'clock',
        label: 'Native clock',
        state: 'yellow',
        detail: 'watchdog event is not on the books — clock unwatched',
        lastChange: null
      }
    }
    const min = minutesAgo(iso)
    const state: State = min < 10 ? 'green' : min < 20 ? 'yellow' : 'red'
    return {
      id: 'clock',
      label: 'Native clock',
      state,
      detail:
        state === 'green'
          ? `last fire ${min} min ago — clock alive`
          : `newest fire ${min} min ago — the clock looks ${state === 'red' ? 'dead' : 'slightly stale'}`,
      lastChange: null
    }
  }
}