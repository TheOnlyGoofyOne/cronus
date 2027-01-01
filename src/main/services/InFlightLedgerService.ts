import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { cronusRoot } from './dataPaths'

/**
 * CRN-32 ITEM 3 — THE IN-FLIGHT LEDGER (the organ).
 *
 * The write-ahead note: intent hits disk BEFORE the work (a crash gives her
 * no chance to write anything when it happens), so after any death the disk
 * knows more than her memory does. NOT a tool-call log (the audit trail is
 * append-only history) — this is distilled OPEN STATE: jobs launched, steps
 * pending, claims unchecked. Entries clear ONLY when confirmed done.
 *
 * Home: cronus/in-flight/session-<conversationId>.json — a sibling of
 * compaction-handoffs/ (the plan reuses its write-ahead + rides-next-turn
 * pattern; JSON instead of markdown because this file is machine-managed
 * state with a lifecycle, not prose for the summarizer).
 *
 * House rule: never throws. A ledger failure must never break the turn —
 * the ledger is the safety net, not the product.
 */

export interface InFlightEntry {
  id: string
  /** what was launched/started, human-readable */
  tool: string
  /** the command when the entry is a background job */
  command?: string
  /** OS pid when known — item 4 reconciles liveness against it */
  pid?: number
  /** expected artifact paths the agent said this work should produce */
  artifacts: string[]
  note?: string
  status: 'open' | 'done' | 'interrupted'
  recordedAt: string
  closedAt?: string
}

interface InFlightFile {
  sessionId: number
  title: string
  updatedAt: string
  entries: InFlightEntry[]
}

/** how long an entry may haunt before the sweep retires it (no forever notes) */
const HAUNT_MS = 72 * 3600_000

export class InFlightLedgerService {
  private dir(): string {
    return join(cronusRoot(), 'in-flight')
  }

  private file(sessionId: number): string {
    return join(this.dir(), `session-${sessionId}.json`)
  }

  private read(sessionId: number): InFlightFile | null {
    try {
      const p = this.file(sessionId)
      if (!existsSync(p)) return null
      const parsed = JSON.parse(readFileSync(p, 'utf-8')) as InFlightFile
      if (!Array.isArray(parsed.entries)) return null
      return parsed
    } catch (err) {
      console.warn('[in-flight] read failed:', err)
      return null
    }
  }

  private write(data: InFlightFile): void {
    try {
      mkdirSync(this.dir(), { recursive: true })
      data.updatedAt = new Date().toISOString()
      writeFileSync(this.file(data.sessionId), JSON.stringify(data, null, 1), 'utf-8')
    } catch (err) {
      console.warn('[in-flight] write failed:', err)
    }
  }

  /** sweep: retire entries older than the haunt window so old notes never
   *  ride forever. Called from renderOpen — reads stay cheap. */
  private sweep(data: InFlightFile): boolean {
    const cutoff = Date.now() - HAUNT_MS
    const keep = data.entries.filter((e) => {
      if (e.status !== 'open') return true // closed entries fall with the file
      return new Date(e.recordedAt).getTime() > cutoff
    })
    return keep.length !== data.entries.length ? ((data.entries = keep), true) : false
  }

  /** record a write-ahead entry (called at LAUNCH — deaths are when people
   *  forget, so the note exists before the risk). Never throws. */
  record(sessionId: number, title: string, entry: Omit<InFlightEntry, 'id' | 'status' | 'recordedAt'>): string {
    const id = `if-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`
    try {
      const data = this.read(sessionId) ?? { sessionId, title, updatedAt: '', entries: [] }
      data.title = title || data.title
      data.entries.push({ ...entry, id, status: 'open', recordedAt: new Date().toISOString() })
      this.write(data)
    } catch (err) {
      console.warn('[in-flight] record failed:', err)
    }
    return id
  }

  /** mark the session's ledger as interrupted by a death (abort / crash /
   *  error exit) — the reason rides the next turn's injection. Open entries
   *  stay open: they are the work still in the air. */
  markInterrupted(sessionId: number, title: string, reason: string): void {
    try {
      const data = this.read(sessionId)
      if (!data) return
      // a death with nothing open is not news — a casual Stop must never
      // haunt the next turn. Only deaths WITH work in the air get recorded.
      if (!data.entries.some((e) => e.status === 'open')) return
      data.title = title || data.title
      data.entries.push({
        id: `if-death-${Date.now().toString(36)}`,
        tool: 'turn-death',
        artifacts: [],
        note: reason,
        status: 'interrupted',
        recordedAt: new Date().toISOString()
      })
      this.write(data)
    } catch (err) {
      console.warn('[in-flight] markInterrupted failed:', err)
    }
  }

  /** close an entry — the confirm-done door (the inflight_close tool). */
  close(sessionId: number, id: string, note?: string): boolean {
    try {
      const data = this.read(sessionId)
      if (!data) return false
      const e = data.entries.find((x) => x.id === id)
      if (!e || e.status !== 'open') return false
      e.status = 'done'
      e.closedAt = new Date().toISOString()
      if (note) e.note = (e.note ? e.note + ' — ' : '') + note
      this.write(data)
      return true
    } catch (err) {
      console.warn('[in-flight] close failed:', err)
      return false
    }
  }

  /** item 4 — liveness reconciliation at render time: is the pid alive, do
   *  the recorded artifacts exist? The annotations ride the injection so the
   *  turn checks REALITY before it claims anything. */
  private annotate(e: InFlightEntry): string[] {
    const facts: string[] = []
    if (e.pid != null) {
      try {
        const r = spawnSync('tasklist', ['/FI', `PID eq ${e.pid}`, '/NH'], {
          windowsHide: true,
          timeout: 4000
        })
        const out = String(r.stdout ?? '')
        facts.push(out.includes(String(e.pid)) ? `pid ${e.pid} ALIVE` : `pid ${e.pid} DEAD`)
      } catch {
        facts.push(`pid ${e.pid} liveness unknown`)
      }
    }
    for (const a of e.artifacts) {
      facts.push(existsSync(a) ? `artifact EXISTS: ${a}` : `artifact MISSING: ${a}`)
    }
    return facts
  }

  /** the wake injection: '' when nothing is open, else the "check these
   *  first" block with liveness facts already reconciled. Never throws. */
  renderOpen(sessionId: number): string {
    try {
      const data = this.read(sessionId)
      if (!data) return ''
      if (this.sweep(data)) this.write(data)
      const open = data.entries.filter((e) => e.status === 'open')
      const deaths = data.entries.filter((e) => e.status === 'interrupted').slice(-3)
      if (!open.length && !deaths.length) return ''
      const lines: string[] = []
      for (const e of open) {
        const facts = this.annotate(e)
        lines.push(
          `- [${e.id}] ${e.tool}${e.command ? `: ${e.command}` : ''}` +
            (e.note ? ` (${e.note})` : '') +
            (facts.length ? ` — ${facts.join('; ')}` : '') +
            ` — recorded ${e.recordedAt}`
        )
      }
      const deathLines = deaths.map((d) => `- [turn died] ${d.note} — recorded ${d.recordedAt}`)
      return (
        `\n\n[IN-FLIGHT LEDGER: this session died or was interrupted with work ` +
        `possibly still in the air. CHECK THESE FIRST — verify each with your own ` +
        `tool calls at the RECORDED paths before claiming anything about state, ` +
        `then close each with inflight_close once confirmed. Report the truth from ` +
        `these checks, never from memory:]\n` +
        [...deathLines, ...lines].join('\n')
      )
    } catch (err) {
      console.warn('[in-flight] renderOpen failed:', err)
      return ''
    }
  }

  /** drop the ledger file for a session (called when the chat is deleted —
   *  no orphan notes for dead sessions). Best-effort. */
  forget(sessionId: number): void {
    try {
      rmSync(this.file(sessionId), { force: true })
    } catch {
      /* the sweep and forget are best-effort; never break the caller */
    }
  }
}