import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { cronusRoot } from './dataPaths'
import type { MemoryService } from './MemoryService'

/** The three live categories (CRN-29) — the legacy union values stay in
 *  MemoryCategory for old rows, but the sleep job only ever writes these. */
type LiveCategory = 'semantic' | 'episodic' | 'procedural'

/**
 * CRN-29 M2 — the nightly sleep job. While the director sleeps, the box
 * digests the day: it reads every conversation since the last successful
 * run, distills it through an ALREADY-RESIDENT brain (the VRAM law holds —
 * a cold box gets an honest skip, never a model load), and writes the
 * keepers into long-term memory with source = 'sleep-job'.
 *
 * The three live categories (Alan's ruling 2026-12-31):
 *   semantic   — facts about the person
 *   episodic   — what happened ("last night we...")
 *   procedural — how things are done around here
 *
 * MemPalace lesson baked in: verbatim words stay the source of truth in the
 * conversation DB — this job distills LIGHTLY and never over-extracts.
 *
 * Runs are logged to sleep-logs\ as markdown (the orchestrator must SEE its
 * own wiring). The window advances ONLY on a successful run — a skipped or
 * failed night loses no material; the next run picks it up.
 */

export interface SleepRunResult {
  status: 'clean' | 'skipped' | 'error'
  detail: string
  distilled: Record<LiveCategory, number>
  rolledUp?: number
  logPath: string | null
}

interface SleepDeps {
  memory: MemoryService
}

const ROLLUP_DAYS = 7
const MAX_ITEMS_PER_CATEGORY = 8
const ITEM_CAP = 500

const DISTILL_LAW = [
  'You are the memory distiller for a personal AI assistant. You are given the day of conversations between the orchestrator and the director.',
  'Distill what is worth remembering across conversations. Three buckets:',
  '- semantic: durable facts about the person (people, places, preferences, decisions that change future behavior).',
  '- episodic: what actually happened today, as one-line digests.',
  '- procedural: how things are done around here — rules, lessons, workflow truths worth repeating.',
  'HARD RULES: one self-contained sentence per item. Maximum 8 items total across all buckets. Skip small talk, failed experiments that were abandoned, and anything the conversation itself already settled as temporary. Never invent — every item must be traceable to a word in the material. Words only, no emoji or symbol glyphs. If nothing is worth keeping, return empty arrays — an honest empty night is a good night.',
  'Respond with STRICT JSON only, no prose, no code fences: {"semantic":[...],"episodic":[...],"procedural":[...]}'
].join(' ')

function sleepLogsHome(): string {
  return join(cronusRoot(), 'sleep-logs')
}

export class SleepJobService {
  constructor(private deps: SleepDeps) {}

  /** the fire entry point — PushEventService dispatches spec 'memorysleep' here */
  async run(): Promise<SleepRunResult> {
    const dir = sleepLogsHome()
    let logPath: string | null = null
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* the run log is best-effort; the run itself still counts */
    }
    const lastRun = this.readLastRun()
    const material = this.deps.memory.sleepMaterial(lastRun ?? '1970-01-01T00:00:00.000Z')
    if (!material.trim()) {
      const res: SleepRunResult = {
        status: 'skipped',
        detail: 'no new material since the last run — nothing to dream on',
        distilled: { semantic: 0, episodic: 0, procedural: 0 },
        logPath: null
      }
      this.writeLog(dir, res, '(no material)')
      return res
    }
    const brain = await this.pickResidentBrain()
    if (!brain) {
      const res: SleepRunResult = {
        status: 'skipped',
        detail: 'no resident brain — the VRAM law holds, nothing was loaded; material waits for the next run',
        distilled: { semantic: 0, episodic: 0, procedural: 0 },
        logPath: null
      }
      this.writeLog(dir, res, '(no resident brain)')
      return res
    }
    let items: Record<LiveCategory, string[]>
    try {
      items = await this.distill(brain, material)
    } catch (err) {
      const res: SleepRunResult = {
        status: 'error',
        detail: `distillation failed — ${String(err)}; the window did NOT advance, material waits`,
        distilled: { semantic: 0, episodic: 0, procedural: 0 },
        logPath: null
      }
      this.writeLog(dir, res, `(distill failed: ${String(err)})`)
      return res
    }
    const distilled = { semantic: 0, episodic: 0, procedural: 0 }
    const notes: string[] = []
    for (const cat of ['semantic', 'episodic', 'procedural'] as LiveCategory[]) {
      for (const raw of items[cat] ?? []) {
        const content = this.sanitizeItem(raw)
        if (!content) continue
        if (this.alreadyRemembered(content)) {
          notes.push(`skipped duplicate: ${content.slice(0, 60)}`)
          continue
        }
        const id = await this.deps.memory.saveMemory(content, cat, {
          source: 'sleep-job',
          tags: 'nightly-digest'
        })
        if (id > 0) {
          distilled[cat]++
          notes.push(`[${cat}] #${id}: ${content}`)
        }
      }
    }
    const rolledUp = await this.weeklyRollup(notes)
    const res: SleepRunResult = {
      status: 'clean',
      detail:
        `distilled ${distilled.semantic + distilled.episodic + distilled.procedural} memories ` +
        `(semantic ${distilled.semantic}, episodic ${distilled.episodic}, procedural ${distilled.procedural})` +
        (rolledUp ? `; rolled up ${rolledUp} old episodic rows` : ''),
      distilled,
      rolledUp,
      logPath: null
    }
    logPath = this.writeLog(dir, res, notes.join('\n'))
    // the window advances ONLY here — on a successful run
    this.writeLastRun(new Date().toISOString())
    return { ...res, logPath }
  }

  /** manual-fire helper for batteries and tests — same path as the clock */
  async runNow(): Promise<SleepRunResult> {
    return this.run()
  }

  // ── internals ──────────────────────────────────────────────────────

  private alreadyRemembered(content: string): boolean {
    return this.deps.memory
      .listMemories()
      .some((m) => m.content === content && !m.validUntil && !m.source?.includes('rollup'))
  }

  private sanitizeItem(raw: string): string {
    const s = String(raw ?? '').trim().replace(/\s+/g, ' ')
    if (s.length < 12) return ''
    return s.length > ITEM_CAP ? s.slice(0, ITEM_CAP - 1).trimEnd() + '…' : s
  }

  private async distill(
    brain: { baseUrl: string; model: string },
    material: string
  ): Promise<Record<LiveCategory, string[]>> {
    const res = await fetch(`${brain.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: brain.model,
        max_tokens: 8192, // the house lesson: reasoning models need the budget
        temperature: 0.3, // distillation is not creative writing
        messages: [
          { role: 'system', content: DISTILL_LAW },
          { role: 'user', content: material }
        ]
      }),
      signal: AbortSignal.timeout(120_000)
    })
    if (!res.ok) throw new Error(`brain answered ${res.status}`)
    const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = j.choices?.[0]?.message?.content?.trim()
    if (!content) throw new Error('brain returned empty content')
    // strip code fences if the model added them anyway, then parse
    const cleaned = content.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim()
    const parsed = JSON.parse(cleaned) as Partial<Record<LiveCategory, unknown>>
    const out: Record<LiveCategory, string[]> = { semantic: [], episodic: [], procedural: [] }
    for (const cat of ['semantic', 'episodic', 'procedural'] as LiveCategory[]) {
      const arr = parsed[cat]
      if (Array.isArray(arr)) out[cat] = arr.filter((x): x is string => typeof x === 'string').slice(0, MAX_ITEMS_PER_CATEGORY)
    }
    return out
  }

  /** Resident-brain probe — the same law the morning brief rides: Basalt if
   *  it holds the card, else an ALREADY-RESIDENT Ollama model. Never loads. */
  private async pickResidentBrain(): Promise<{ baseUrl: string; model: string } | null> {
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

  /** Weekly roll-up (Alan's ruling): episodic rows older than ROLLUP_DAYS
   *  get consolidated into ONE digest row — the old rows are end-dated
   *  (history survives), the digest carries the one-liners forward. */
  private async weeklyRollup(notes: string[]): Promise<number | undefined> {
    const lastPath = join(sleepLogsHome(), 'last-rollup.json')
    let due = true
    try {
      if (existsSync(lastPath)) {
        const meta = JSON.parse(readFileSync(lastPath, 'utf-8')) as { at?: string }
        if (meta.at) {
          const days = (Date.now() - new Date(meta.at).getTime()) / 86_400_000
          if (days < ROLLUP_DAYS) due = false
        }
      }
    } catch {
      /* unreadable marker — roll up, the cost is one digest row */
    }
    if (!due) return undefined
    const cutoff = new Date(Date.now() - ROLLUP_DAYS * 86_400_000).toISOString()
    const old = this.deps.memory
      .listMemories()
      .filter(
        (m) =>
          m.category === 'episodic' &&
          m.createdAt < cutoff &&
          !m.validUntil &&
          !m.source?.includes('rollup')
      )
    if (old.length < 3) return undefined
    const digest =
      `Week digest of ${old.length} episodes before ${cutoff.slice(0, 10)}: ` +
      old
        .map((m) => m.content.length > 100 ? m.content.slice(0, 99).trimEnd() + '…' : m.content)
        .join(' | ')
        .slice(0, 1600)
    const id = await this.deps.memory.saveMemory(digest, 'episodic', {
      source: 'sleep-job-rollup',
      tags: 'weekly-rollup'
    })
    if (id <= 0) return undefined
    for (const m of old) this.deps.memory.revokeMemory(m.id)
    try {
      mkdirSync(sleepLogsHome(), { recursive: true })
      writeFileSync(lastPath, JSON.stringify({ at: new Date().toISOString() }), 'utf-8')
    } catch {
      /* marker is best-effort */
    }
    notes.push(`[rollup] #${id}: consolidated ${old.length} old episodic rows`)
    return old.length
  }

  private readLastRun(): string | null {
    try {
      const p = join(sleepLogsHome(), 'last-run.json')
      if (!existsSync(p)) return null
      const meta = JSON.parse(readFileSync(p, 'utf-8')) as { at?: string }
      return meta.at ?? null
    } catch {
      return null
    }
  }

  private writeLastRun(at: string): void {
    try {
      mkdirSync(sleepLogsHome(), { recursive: true })
      writeFileSync(join(sleepLogsHome(), 'last-run.json'), JSON.stringify({ at }), 'utf-8')
    } catch {
      /* best-effort */
    }
  }

  private writeLog(dir: string, res: SleepRunResult, notes: string): string | null {
    try {
      mkdirSync(dir, { recursive: true })
      const now = new Date()
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
        now.getDate()
      ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`
      const path = join(dir, `sleep-${stamp}.md`)
      writeFileSync(
        path,
        `# Sleep job run\n\nstatus: ${res.status} | fired: ${now.toISOString()} | ${res.detail}\n\n---\n\n${notes || '(no notes)'}\n`,
        'utf8'
      )
      return path
    } catch {
      return null
    }
  }
}