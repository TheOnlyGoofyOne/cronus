import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dataHome, cronusRoot } from '../dataPaths'

/** one row shape from the ledger — loose on purpose, the DB is the truth */
type Row = Record<string, unknown>

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): {
    get(...params: unknown[]): Row | undefined
    all(...params: unknown[]): Row[]
    run(...params: unknown[]): { lastInsertRowid: number | bigint; changes: number }
  }
  close(): void
}

/**
 * EUNOMIA (CRN-18): the house of record, in-process. Cronus writes her own
 * build record — receipts land in the SAME session they happen (the
 * Ticket-Sync Law, extended from board to database). Shares
 * databases\eunomia.db with the standalone MCP server via WAL; the SQL here
 * mirrors tools\eunomia-mcp\server.mjs verb for verb (few verbs, many
 * skills — digest + receipt are the whole in-process surface).
 */
export class EunomiaService {
  private db: SqliteDatabase | null = null

  async init(): Promise<void> {
    try {
      const sqlite = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (path: string) => SqliteDatabase
      }
      const db = new sqlite.DatabaseSync(join(dataHome(), 'eunomia.db'))
      // single-source schema — dev runs from the project root so the .sql
      // is on disk; a packaged install would bundle it (not this mode).
      try {
        db.exec(
          readFileSync(join(cronusRoot(), 'src', 'main', 'services', 'eunomia', 'schema.sql'), 'utf8')
        )
      } catch {
        /* schema already applied — tables persist across boots */
      }
      this.db = db
      console.log('[eunomia] node:sqlite active, house of record open')
    } catch (err) {
      console.warn('[eunomia] unavailable, build record dormant:', err)
    }
  }

  private q(sql: string, ...params: unknown[]): Row[] {
    if (!this.db) return []
    return this.db.prepare(sql).all(...params)
  }

  private findProject(prefix: string): Row | undefined {
    return this.q('SELECT * FROM projects WHERE prefix = ?', prefix.toUpperCase())[0]
  }

  /** full project state in one call — rows only, zero doc reads */
  digest(project?: string): Row[] {
    const projects: Row[] = project
      ? [this.findProject(project)].filter((p): p is Row => Boolean(p))
      : this.q('SELECT * FROM projects ORDER BY prefix')
    return projects.map((p) => ({
      project: {
        prefix: p.prefix,
        name: p.name,
        // migrated projects keep their EXISTING doc home (absolute path);
        // born projects live under eunomia\
        folder: /^[A-Za-z]:[\\/]/.test(String(p.folder)) ? String(p.folder) : `eunomia\\${p.folder}`,
        status: p.status
      },
      docs: 'six-doc scaffold + ticket docs live in the project folder above',
      tickets: this.q(
        'SELECT number, title, status, priority, doc_path FROM tickets WHERE project_id = ? ORDER BY number',
        p.id
      ),
      openSubtasks: this.q(
        `SELECT COUNT(*) AS n FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
         WHERE t.project_id = ? AND s.completed = 0`,
        p.id
      )[0].n,
      receiptCount: this.q('SELECT COUNT(*) AS n FROM receipts WHERE project_id = ?', p.id)[0].n,
      lastReceipts: this.q(
        'SELECT kind, summary, created_at FROM receipts WHERE project_id = ? ORDER BY id DESC LIMIT 5',
        p.id
      )
    }))
  }

  /** ONE concise-sentence receipt. Never throws — the record must not kill
   *  the turn it records, but a failure is always LOGGED (silent loss is the
   *  only sin here). */
  receipt(opts: {
    project: string
    ticketNumber?: number
    kind?: string
    summary: string
    docPath?: string
  }): { ok: boolean; id?: number; error?: string } {
    try {
      if (!this.db) return { ok: false, error: 'eunomia unavailable' }
      const project = this.findProject(opts.project)
      if (!project) return { ok: false, error: `no project ${opts.project.toUpperCase()}` }
      // ids are TEXT (ULID) — never Number() them; the standalone MCP
      // server got this right and the in-process twin got it wrong (bug
      // caught by the M4 kanban probe: FK violation + silent no-op UPDATE)
      let ticketId: string | null = null
      if (opts.ticketNumber !== undefined) {
        const t = this.q(
          'SELECT id FROM tickets WHERE project_id = ? AND number = ?',
          project.id,
          opts.ticketNumber
        )[0]
        if (!t) return { ok: false, error: `no ticket #${opts.ticketNumber} in ${project.prefix}` }
        ticketId = String(t.id)
      }
      const info = this.db
        .prepare(
          'INSERT INTO receipts (project_id, ticket_id, kind, summary, doc_path, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(project.id, ticketId, opts.kind ?? 'event', opts.summary.trim(), opts.docPath ?? '', new Date().toISOString())
      return { ok: true, id: Number(info.lastInsertRowid) }
    } catch (err) {
      console.error('[eunomia] receipt write failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Ticket-Sync on the record side (CRN-18 M2.2): status moves on work
   *  start, subtasks tick with the verified step. Exact-title subtask match
   *  only — an ambiguous match is an error, never a guess. */
  ticketWrite(opts: {
    project: string
    ticketNumber: number
    status?: string
    subtaskTitle?: string
    subtaskCompleted?: boolean
  }): { ok: boolean; error?: string } {
    try {
      if (!this.db) return { ok: false, error: 'eunomia unavailable' }
      const project = this.findProject(opts.project)
      if (!project) return { ok: false, error: `no project ${opts.project.toUpperCase()}` }
      const ticket = this.q(
        'SELECT id FROM tickets WHERE project_id = ? AND number = ?',
        project.id,
        opts.ticketNumber
      )[0]
      if (!ticket) return { ok: false, error: `no ticket #${opts.ticketNumber} in ${project.prefix}` }
      const ticketId = String(ticket.id)
      const now = new Date().toISOString()
      if (opts.status) {
        if (!['todo', 'in_progress', 'done'].includes(opts.status)) {
          return { ok: false, error: `bad status ${opts.status} — todo | in_progress | done` }
        }
        this.db
          .prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?')
          .run(opts.status, now, ticketId)
      }
      if (opts.subtaskTitle) {
        const matches = this.q(
          'SELECT id FROM subtasks WHERE ticket_id = ? AND title = ?',
          ticketId,
          opts.subtaskTitle
        )
        if (matches.length === 0) return { ok: false, error: `no subtask titled "${opts.subtaskTitle}" on #${opts.ticketNumber}` }
        if (matches.length > 1) return { ok: false, error: `"${opts.subtaskTitle}" matches ${matches.length} subtasks — ambiguous, refusing to guess` }
        this.db
          .prepare('UPDATE subtasks SET completed = ?, updated_at = ? WHERE id = ?')
          .run(opts.subtaskCompleted ? 1 : 0, now, String(matches[0].id))
      }
      if (!opts.status && !opts.subtaskTitle) {
        return { ok: false, error: 'nothing to write — pass status and/or subtask fields' }
      }
      return { ok: true }
    } catch (err) {
      console.error('[eunomia] ticket write failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Ticket BIRTH (CRN-18 follow-up): the record had no create path, so a
   *  test-session agent improvised raw SQL — the verbs must be the ONLY
   *  door. Number is max+1 within the project; subtasks born unticked. */
  ticketCreate(opts: {
    project: string
    title: string
    priority?: string
    description?: string
    subtasks?: string[]
  }): { ok: boolean; number?: number; error?: string } {
    try {
      if (!this.db) return { ok: false, error: 'eunomia unavailable' }
      const project = this.findProject(opts.project)
      if (!project) return { ok: false, error: `no project ${opts.project.toUpperCase()}` }
      const title = opts.title.trim()
      if (!title) return { ok: false, error: 'empty title — a ticket without a name is a rumour' }
      const priority = opts.priority ?? 'medium'
      if (!['low', 'medium', 'high'].includes(priority)) {
        return { ok: false, error: `bad priority ${priority} — low | medium | high` }
      }
      const max = this.q('SELECT COALESCE(MAX(number), 0) AS n FROM tickets WHERE project_id = ?', project.id)[0].n
      const ticketId = randomUUID()
      const now = new Date().toISOString()
      const number = Number(max) + 1
      this.db
        .prepare(
          'INSERT INTO tickets (id, project_id, number, title, status, priority, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(ticketId, project.id, number, title, 'todo', priority, opts.description?.trim() ?? '', now, now)
      for (const st of opts.subtasks ?? []) {
        const t = st.trim()
        if (!t) continue
        this.db
          .prepare('INSERT INTO subtasks (id, ticket_id, title, completed, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
          .run(randomUUID(), ticketId, t, now, now)
      }
      return { ok: true, number }
    } catch (err) {
      console.error('[eunomia] ticket create failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** M4 kanban: the project selector's data — prefix, name, status */
  projectsList(): Row[] {
    return this.q('SELECT prefix, name, status FROM projects ORDER BY prefix')
  }

  /** M4 kanban: one project's board — every ticket with its subtask
   *  done/total counts, so a card can show progress without doc reads */
  board(project: string): { ok: boolean; error?: string; tickets?: Row[] } {
    try {
      if (!this.db) return { ok: false, error: 'eunomia unavailable' }
      const p = this.findProject(project)
      if (!p) return { ok: false, error: `no project ${project.toUpperCase()}` }
      const tickets = this.q(
        `SELECT t.number, t.title, t.status, t.priority,
                (SELECT COUNT(*) FROM subtasks s WHERE s.ticket_id = t.id AND s.completed = 1) AS sub_done,
                (SELECT COUNT(*) FROM subtasks s WHERE s.ticket_id = t.id) AS sub_total
         FROM tickets t WHERE t.project_id = ? ORDER BY t.number`,
        p.id
      )
      return { ok: true, tickets }
    } catch (err) {
      console.error('[eunomia] board read failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** M4 kanban: a drag between columns is a status move — the record moves
   *  AND the move is receipted, same session (Ticket-Sync Law) */
  move(opts: {
    project: string
    ticketNumber: number
    status: string
  }): { ok: boolean; error?: string } {
    const moved = this.ticketWrite({
      project: opts.project,
      ticketNumber: opts.ticketNumber,
      status: opts.status
    })
    if (!moved.ok) return moved
    const noted = this.receipt({
      project: opts.project,
      ticketNumber: opts.ticketNumber,
      kind: 'move',
      summary: `Kanban drag: ticket #${opts.ticketNumber} moved to ${opts.status}.`
    })
    return noted.ok ? { ok: true } : { ok: false, error: noted.error }
  }

  close(): void {
    this.db?.close()
    this.db = null
  }
}