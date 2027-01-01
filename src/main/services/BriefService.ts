import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'path'
import { briefsHome } from './dataPaths'
import { cronMatches, dateKey, parseCron } from './PushEventService'
// CRN-23: the ntfy door is shared — SchedulerService pushes through the same module
import { pushNtfy } from './ntfyPush'
import type { MonitorWatcher, PushEventMeta } from '@shared/types'

/**
 * CRN-22 — the MB-1 morning brief generator. Legs (overnight receipts,
 * active projects, waiting-on-director, relevant/newest/oldest tickets,
 * weather, today, system health) are gathered HONESTLY — one dead leg
 * degrades that leg only, never the brief (the hha BUG-12 lesson). The
 * composer rides an ALREADY-RESIDENT brain only; the VRAM law holds:
 * a cold box gets an honest degraded brief, never a model load.
 */

export interface BriefLegs {
  overnight: Array<{ kind: string; summary: string; project: string }>
  activeProjects: Array<{ name: string; count: number; latest: string }>
  relevant: Array<{ title: string; project: string; priority: string; status: string }>
  newest: { title: string; project: string; createdAt: string } | null
  oldest: { title: string; project: string; createdAt: string } | null
  parked: string[]
}

export interface BriefResult {
  status: 'clean' | 'error'
  detail: string | null
  briefPath: string | null
}

/** structural dep shapes — no circular imports, easy to fake in tests */
interface EunomiaLike {
  briefLegs(sinceIso: string): BriefLegs
}
interface McpLike {
  list(): Array<{ id: string; status: string }>
}
interface SchedulerLike {
  list(): Array<{ label: string; enabled: boolean; nextFireAt: string }>
}
/** CRN-30: the brief's health line reads the ONE probe source now */
interface HealthProbeLike {
  run(): Promise<MonitorWatcher[]>
}

export interface BriefDeps {
  eunomia: EunomiaLike
  mcp: McpLike
  scheduler: SchedulerLike
  pushEventsList: () => PushEventMeta[]
  toolCount: () => number
  sleepMemories: () => string[]
  healthProbe: HealthProbeLike
}

const EMPTY_LEGS: BriefLegs = {
  overnight: [],
  activeProjects: [],
  relevant: [],
  newest: null,
  oldest: null,
  parked: []
}

/**
 * The voice law (Alan's pass-3 ruling, 2026-12-30): never "you," "me," or
 * "Alan" anywhere in Cronus. The human is the director; the system is the
 * orchestrator. The composer prompt enforces it; this comment records it.
 */
const VOICE_LAW = [
  'You are the orchestrator of a personal AI system, writing its morning brief for the director.',
  'VOICE LAW: never use the words "you", "me", or "Alan" anywhere. The human is "the director"; the system is "the orchestrator".',
  'Warm, direct, phone-readable — a real person on a dev channel, not a butler. Rotate the greeting phrasing; never open the same way twice.',
  'HARD BUDGET: 600 characters total. No filler, no preamble.',
  'Every fact in the input is REAL. If a source says "unavailable", say so honestly in one short clause — never invent content.',
  'Weave the input blocks into short prose lines or bullets. Words only — no emoji, no symbol glyphs.',
  'End with one short warm closing line addressed to the director.'
].join(' ')

const WMO: Record<number, string> = {
  0: 'clear',
  1: 'mostly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'fog',
  48: 'freezing fog',
  51: 'light drizzle',
  53: 'drizzle',
  55: 'heavy drizzle',
  61: 'light rain',
  63: 'rain',
  65: 'heavy rain',
  71: 'light snow',
  73: 'snow',
  75: 'heavy snow',
  80: 'light showers',
  81: 'showers',
  82: 'heavy showers',
  95: 'thunderstorm',
  96: 'thunderstorm with hail',
  99: 'thunderstorm with heavy hail'
}

async function pingUrl(url: string, timeoutMs = 2500): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok || res.status < 500 // a 404 still means the door answered
  } catch {
    return false
  }
}

/** Palm Bay, FL — the house coordinates, °F per ruling. WeatherService owns
 *  the HUD card; this leg is its own fetch so a dead HUD card never kills
 *  the brief. */
async function weatherLeg(): Promise<string> {
  try {
    const url =
      'https://api.open-meteo.com/v1/forecast?latitude=27.99&longitude=-80.60' +
      '&current=temperature_2m,weather_code' +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
      '&forecast_days=1&temperature_unit=fahrenheit'
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return 'unavailable — do not invent'
    const b = (await res.json()) as {
      current?: { temperature_2m?: number; weather_code?: number }
      daily?: {
        temperature_2m_max?: number[]
        temperature_2m_min?: number[]
        precipitation_probability_max?: number[]
      }
    }
    const now = b.current?.temperature_2m
    if (now === undefined) return 'unavailable — do not invent'
    const desc = WMO[b.current?.weather_code ?? -1] ?? 'unknown conditions'
    const hi = b.daily?.temperature_2m_max?.[0]
    const lo = b.daily?.temperature_2m_min?.[0]
    const rain = b.daily?.precipitation_probability_max?.[0]
    return (
      `${Math.round(now)}°F, ${desc}` +
      (hi !== undefined && lo !== undefined ? `, high ${Math.round(hi)}°F, low ${Math.round(lo)}°F` : '') +
      (rain !== undefined ? `, rain chance ${Math.round(rain)}%` : '')
    )
  } catch {
    return 'unavailable — do not invent'
  }
}


export class BriefService {
  constructor(private deps: BriefDeps) {}

  /** the fire entry point PushEventService calls for background events */
  async generateAndPush(event: PushEventMeta): Promise<BriefResult> {
    if (event.spec !== 'mb1') {
      // v1: only the mb1 spec has a composer. Any other background event
      // rides its prompt raw — honest, and the Settings page shows what it
      // is. Chat-mode events never land here.
      const body = event.prompt.trim() || '(no prompt set for this event)'
      return this.finish(event, body, 'raw — no composer for this spec')
    }
    const snapshot = await this.buildSnapshot()
    const { text, brain } = await this.compose(snapshot)
    const body = this.enforceBudget(text)
    return this.finish(event, body, brain)
  }

  /** gather every leg honestly — one dead leg degrades that leg only */
  private async buildSnapshot(): Promise<string> {
    const sinceIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const [legs, weather, health, today, sleep] = await Promise.all([
      Promise.resolve<BriefLegs>(this.deps.eunomia.briefLegs(sinceIso)).catch(() => {
        console.warn('[brief] eunomia leg failed — degrading that leg only')
        return EMPTY_LEGS
      }),
      weatherLeg(),
      this.healthLeg().catch(() => 'health check failed — unknown'),
      Promise.resolve(this.todayLeg()),
      Promise.resolve(this.deps.sleepMemories()).catch(() => {
        console.warn('[brief] sleep leg failed — degrading that leg only')
        return [] as string[]
      })
    ])
    const blocks: string[] = []
    // CRN-29: the overnight-learnings line — what the sleep job dreamed,
    // or an honest silence when it distilled nothing.
    if (sleep.length) {
      blocks.push(
        'OVERNIGHT LEARNINGS (what the memory sleep job distilled in the last 24 hours):\n' +
          sleep.map((m) => `- ${m}`).join('\n')
      )
    } else {
      blocks.push('OVERNIGHT LEARNINGS: the sleep job distilled nothing new — say so honestly in a few words.')
    }
    if (legs.overnight.length) {
      blocks.push(
        'OVERNIGHT (last 24 hours, newest first):\n' +
          legs.overnight.map((r) => `- [${r.kind}] ${r.project}: ${r.summary}`).join('\n')
      )
    }
    if (legs.activeProjects.length) {
      blocks.push(
        'MOST ACTIVE PROJECTS:\n' +
          legs.activeProjects.map((p) => `- ${p.name} (${p.count} receipts): ${p.latest}`).join('\n')
      )
    }
    if (legs.parked.length) {
      blocks.push('WAITING ON DIRECTOR:\n' + legs.parked.map((p) => `- ${p}`).join('\n'))
    }
    if (legs.relevant.length) {
      blocks.push(
        'MOST RELEVANT TICKETS:\n' +
          legs.relevant.map((t) => `- ${t.title} (${t.project} — ${t.status}, ${t.priority})`).join('\n')
      )
    }
    if (legs.newest) blocks.push(`NEWEST TICKET: ${legs.newest.title} (${legs.newest.project})`)
    if (legs.oldest) blocks.push(`OLDEST OPEN TICKET: ${legs.oldest.title} (${legs.oldest.project})`)
    blocks.push(`WEATHER (Palm Bay): ${weather}`)
    blocks.push(`TODAY: ${today}`)
    blocks.push(`HEALTH: ${health}`)
    return blocks.join('\n\n')
  }

  private todayLeg(): string {
    const parts: string[] = []
    const today = dateKey(new Date())
    for (const s of this.deps.scheduler.list()) {
      if (s.enabled && s.nextFireAt && dateKey(new Date(s.nextFireAt)) === today) {
        parts.push(s.label)
      }
    }
    for (const ev of this.deps.pushEventsList()) {
      if (!ev.enabled) continue
      try {
        if (cronMatches(parseCron(ev.cron), new Date())) parts.push(`${ev.name} (push)`)
      } catch {
        /* bad cron — the Settings page shows it; the brief skips it */
      }
    }
    return parts.length ? parts.join('; ') : 'nothing on the books'
  }

  /**
   * CRN-30: the health line reads the ONE probe source (HealthProbeService)
   * instead of its own inline pings — the old gate + Ollama checks are out
   * of scope per Alan's rulings (we watch only what belongs to Cronus).
   * The probe already skips UE5 itself; VRAM law holds — run() is read-only.
   */
  private async healthLeg(): Promise<string> {
    const watchers = await this.deps.healthProbe.run()
    const peers = this.deps.mcp.list()
    const tools = this.deps.toolCount()
    const bad = watchers.filter((w) => w.state !== 'green')
    if (bad.length) {
      return `degraded — ${bad.map((w) => `${w.label} ${w.state}`).join(', ')}; ${tools} tools registered, ${peers.length} MCP peers`
    }
    return `systems nominal — ${tools} tools, ${peers.length} MCP peers connected`
  }

  /**
   * Brain routing: Basalt :8080 if it holds the card (riding its loaded slot
   * loads nothing), else an ALREADY-RESIDENT Ollama model (read /api/ps —
   * never /api/generate). Deviation from the template's "via gate": the gate
   * injects a persona that would violate the brief's voice law — recorded in
   * the build log.
   */
  private async pickBrain(): Promise<{ baseUrl: string; model: string } | null> {
    try {
      const r = await fetch('http://127.0.0.1:8080/health', { signal: AbortSignal.timeout(2000) })
      if (r.ok) {
        const b = (await r.json()) as { loaded?: boolean }
        if (b.loaded) return { baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen4' }
      }
    } catch {
      /* not up — fall through */
    }
    try {
      const r = await fetch('http://127.0.0.1:11434/api/ps', { signal: AbortSignal.timeout(2000) })
      if (r.ok) {
        const b = (await r.json()) as { models?: Array<{ name: string }> }
        const m = (b.models ?? []).find((x) => /qwen3.*8b/i.test(x.name))
        if (m) return { baseUrl: 'http://127.0.0.1:11434/v1', model: m.name }
      }
    } catch {
      /* not up */
    }
    return null
  }

  private async compose(snapshot: string): Promise<{ text: string; brain: string }> {
    const brain = await this.pickBrain()
    if (!brain) {
      return {
        text:
          `Good morning, director. The orchestrator's thinking model was not resident at fire time — ` +
          `no model was loaded (the VRAM law holds). The legs went out raw below rather than not at all:\n\n${snapshot}`,
        brain: 'degraded — no resident model'
      }
    }
    try {
      const res = await fetch(`${brain.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: brain.model,
          max_tokens: 8192, // the house lesson: reasoning models need the budget or content comes back empty
          temperature: 0.7,
          messages: [
            { role: 'system', content: VOICE_LAW },
            { role: 'user', content: snapshot }
          ]
        }),
        signal: AbortSignal.timeout(90_000)
      })
      if (!res.ok) throw new Error(`brain answered ${res.status}`)
      const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
      const content = j.choices?.[0]?.message?.content?.trim()
      if (!content) throw new Error('brain returned empty content')
      return { text: content, brain: brain.model }
    } catch (err) {
      console.warn('[brief] brain compose failed — degrading honestly:', err)
      return {
        text:
          `Good morning, director. The orchestrator's model stumbled mid-brief (${String(err)}) — ` +
          `the legs went out raw below rather than not at all:\n\n${snapshot}`,
        brain: `${brain.model} — compose failed`
      }
    }
  }

  /** 600-char budget with margin; cut at a sentence boundary, never mid-word */
  private enforceBudget(text: string): string {
    const BUDGET = 750
    if (text.length <= BUDGET) return text
    const cut = text.lastIndexOf('.', BUDGET - 1)
    const end = cut > BUDGET * 0.6 ? cut + 1 : BUDGET - 1
    return text.slice(0, end).trimEnd() + '…'
  }

  /** disk log first (the receipt points at it — the orchestrator must SEE
   *  its own wiring), then the ntfy push, then the honest receipt */
  private async finish(
    event: PushEventMeta,
    body: string,
    brain: string
  ): Promise<BriefResult> {
    let briefPath: string | null = null
    try {
      const dir = briefsHome()
      mkdirSync(dir, { recursive: true })
      const now = new Date()
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
        now.getDate()
      ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(
        now.getMinutes()
      ).padStart(2, '0')}`
      const slug =
        event.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'brief'
      briefPath = join(dir, `${slug}-${stamp}.md`)
      writeFileSync(
        briefPath,
        `# ${event.title || event.name}\n\nevent: ${event.name} | fired: ${now.toISOString()} | brain: ${brain} | chars: ${body.length}\n\n---\n\n${body}\n`,
        'utf8'
      )
    } catch (err) {
      console.warn('[brief] disk log failed:', err)
      briefPath = null
    }
    if (!event.ntfyTopic.trim()) {
      // No topic configured — this event is disk-log only. Not an error;
      // the Settings page shows what it is.
      return {
        status: 'clean',
        detail: `no topic configured — disk log only; ${body.length} chars; brain: ${brain}`,
        briefPath
      }
    }
    const pushed = await pushNtfy(event.ntfyTopic, event.title || event.name, body, event.priority, {
      source: 'brief',
      kind: 'brief'
    })
    const detail = `ntfy ${pushed ? 'delivered' : 'FAILED'}; ${body.length} chars; brain: ${brain}`
    if (!pushed) return { status: 'error', detail, briefPath }
    return { status: 'clean', detail, briefPath }
  }
}