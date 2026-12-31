import { execFile } from 'node:child_process'
import { join } from 'path'
import { dataHome } from './dataPaths'
import { DEFAULT_NTFY_TOPIC, type MonitorWatcher } from '@shared/types'
import { pushNtfy } from './ntfyPush'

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
 *  - Alert policy: one ntfy per outage, one "back up" line per recovery,
 *    never repeat-spam while still down. The first cycle seeds the baseline
 *    WITHOUT alerting.
 *  - V1 = observe + alert only. Auto-heal is V2, parked, never built here.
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
   * The watchdog tick (push_event spec 'monitor'). Diff against the last
   * cycle; alert on transitions only. The very first cycle seeds the
   * baseline WITHOUT alerting — a boot with something already down does not
   * fire an alert storm; the state simply stands until it changes.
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
      if (prev === undefined || prev === w.state) continue
      if (w.state === 'red' && prev !== 'red') {
        const ok = await pushNtfy(
          DEFAULT_NTFY_TOPIC,
          `Cronus monitor: ${w.label} down`,
          `The orchestrator's watchdog found ${w.label} unreachable — ${w.detail}. ` +
            'One alert per outage; the recovery line follows when it is back.',
          'high'
        )
        notes.push(`${w.label} down${ok ? ' (alert sent)' : ' (alert push FAILED)'}`)
      } else if (prev === 'red' && w.state !== 'red') {
        const ok = await pushNtfy(
          DEFAULT_NTFY_TOPIC,
          `Cronus monitor: ${w.label} back up`,
          `${w.label} recovered — ${w.detail}.`,
          'default'
        )
        notes.push(`${w.label} recovered${ok ? ' (notice sent)' : ' (notice push FAILED)'}`)
      } else {
        // yellow moves are noted in the receipt, never pushed (fallbacks exist)
        notes.push(`${w.label} moved ${prev} to ${w.state}`)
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