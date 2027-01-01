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
 * mirrors mcp\eunomia\server.mjs verb for verb (CRN-45 full surface —
 * both doors expose the identical five verbs, same schemas, same errors).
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
      // guarded migration (CRN-45): tickets.archived, additive, idempotent —
      // fresh DBs get the column from schema.sql; existing DBs get it here
      const cols = db.prepare('PRAGMA table_info(tickets)').all() as Row[]
      if (!cols.some((c) => String(c.name) === 'archived')) {
        db.exec('ALTER TABLE tickets ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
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

  /** full project state in one call — rows only, zero doc reads.
   *  CRN-45: archived projects and tickets leave the daily pulls; an
   *  explicit project lookup still shows its own archived row. */
  digest(project?: string): Row[] {
    const projects: Row[] = project
      ? [this.findProject(project)].filter((p): p is Row => Boolean(p))
      : this.q("SELECT * FROM projects WHERE status != 'archived' ORDER BY prefix")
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
        'SELECT number, title, status, priority, doc_path, created_at, updated_at FROM tickets WHERE project_id = ? AND archived = 0 ORDER BY number',
        p.id
      ),
      openSubtasks: this.q(
        `SELECT COUNT(*) AS n FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
         WHERE t.project_id = ? AND s.completed = 0 AND t.archived = 0`,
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

  /** Ticket-Sync on the record side (CRN-18 M2.2, CRN-45 full surface):
   *  status moves on work start, EVERY ticket field is editable, and the
   *  subtask lifecycle (tick/untick, rename, delete, position-move with
   *  auto-renumber) runs through exact-title matches only — an ambiguous
   *  match is an error, never a guess. Mirrors mcp\eunomia\server.mjs
   *  ticketWrite() verb for verb. */
  ticketWrite(opts: {
    project: string
    ticketNumber: number
    title?: string
    description?: string
    priority?: string
    docPath?: string
    position?: number
    status?: string
    archive?: boolean
    subtasks?: string[]
    subtaskTitle?: string
    subtaskCompleted?: boolean
    subtaskNewTitle?: string
    subtaskDelete?: boolean
    subtaskPosition?: number
  }): { ok: boolean; message?: string; error?: string } {
    try {
      if (!this.db) return { ok: false, error: 'eunomia unavailable' }
      const project = this.findProject(opts.project)
      if (!project) return { ok: false, error: `no project ${String(opts.project ?? '').toUpperCase()}` }
      const ticket = this.q(
        'SELECT id FROM tickets WHERE project_id = ? AND number = ?',
        project.id,
        opts.ticketNumber
      )[0]
      if (!ticket)
        return {
          ok: false,
          error: `no ticket #${opts.ticketNumber} in ${project.prefix}. To create one, pass create:true with title.`
        }
      const ticketId = String(ticket.id)
      const now = new Date().toISOString()
      let wrote = false

      // ── ticket field edits (CRN-45: "updated" must never mean "ignored") ──
      const sets: string[] = []
      const params: unknown[] = []
      if (opts.title !== undefined) {
        const t = String(opts.title).trim()
        if (!t) return { ok: false, error: 'title cannot be empty — a ticket without a name is a rumour.' }
        sets.push('title = ?')
        params.push(t)
      }
      if (opts.description !== undefined) {
        sets.push('description = ?')
        params.push(String(opts.description))
      }
      if (opts.priority !== undefined) {
        if (!['low', 'medium', 'high'].includes(opts.priority)) {
          return { ok: false, error: `bad priority "${opts.priority}" — use low, medium, or high.` }
        }
        sets.push('priority = ?')
        params.push(opts.priority)
      }
      if (opts.docPath !== undefined) {
        sets.push('doc_path = ?')
        params.push(String(opts.docPath))
      }
      if (opts.position !== undefined) {
        sets.push('position = ?')
        params.push(Number(opts.position))
      }
      if (opts.status !== undefined) {
        if (!['todo', 'in_progress', 'done'].includes(opts.status)) {
          return {
            ok: false,
            error: `bad status "${opts.status}" — use todo, in_progress, or done. To archive the ticket, pass archive:true.`
          }
        }
        sets.push('status = ?')
        params.push(opts.status)
      }
      if (opts.archive !== undefined) {
        sets.push('archived = ?')
        params.push(opts.archive ? 1 : 0)
      }
      if (sets.length) {
        this.db
          .prepare(`UPDATE tickets SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`)
          .run(...params, now, ticketId)
        wrote = true
      }

      // ── subtask batch create (Ticket-Sync: new work gets a box the moment
      //    it is ruled on — mid-build, not only at birth) ──
      if (Array.isArray(opts.subtasks) && opts.subtasks.length) {
        let pos = Number(this.q('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id = ?', ticketId)[0].n)
        for (const st of opts.subtasks) {
          const t = String(st).trim()
          if (!t) continue
          this.db
            .prepare(
              'INSERT INTO subtasks (id, ticket_id, title, completed, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)'
            )
            .run(randomUUID(), ticketId, t, pos, now, now)
          pos += 1
          wrote = true
        }
      }

      // ── subtask lifecycle by exact title ──
      if (opts.subtaskTitle !== undefined) {
        const matches = this.q(
          'SELECT id, title FROM subtasks WHERE ticket_id = ? AND title = ?',
          ticketId,
          opts.subtaskTitle
        )
        if (matches.length === 0)
          return {
            ok: false,
            error: `no subtask titled "${opts.subtaskTitle}" on #${opts.ticketNumber}. To add one, pass a subtasks array with the title.`
          }
        if (matches.length > 1)
          return {
            ok: false,
            error: `"${opts.subtaskTitle}" matches ${matches.length} subtasks — ambiguous, refusing to guess.`
          }
        const subId = String(matches[0].id)
        if (opts.subtaskDelete === true) {
          this.db.prepare('DELETE FROM subtasks WHERE id = ?').run(subId)
          return { ok: true, message: `Subtask "${opts.subtaskTitle}" deleted from #${opts.ticketNumber}.` }
        }
        if (opts.subtaskNewTitle !== undefined) {
          const nt = String(opts.subtaskNewTitle).trim()
          if (!nt) return { ok: false, error: 'subtask_new_title cannot be empty.' }
          const dup = Number(
            this.q(
              'SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id = ? AND title = ? AND id != ?',
              ticketId,
              nt,
              subId
            )[0].n
          )
          if (dup > 0)
            return {
              ok: false,
              error: `another subtask is already titled "${nt}" — renaming would create an ambiguity. Refusing.`
            }
          this.db
            .prepare('UPDATE subtasks SET title = ?, updated_at = ? WHERE id = ?')
            .run(nt, now, subId)
          return { ok: true, message: `Subtask renamed to "${nt}" on #${opts.ticketNumber}.` }
        }
        if (opts.subtaskPosition !== undefined) {
          if (!this.moveSubtask(ticketId, subId, Number(opts.subtaskPosition))) {
            return { ok: false, error: `subtask "${opts.subtaskTitle}" vanished mid-move — refusing to guess.` }
          }
          return {
            ok: true,
            message: `Subtask "${opts.subtaskTitle}" moved to position ${opts.subtaskPosition} (ticket renumbered, no ties).`
          }
        }
        // legacy path: bare tick/untick
        this.db
          .prepare('UPDATE subtasks SET completed = ?, updated_at = ? WHERE id = ?')
          .run(opts.subtaskCompleted === false ? 0 : 1, now, subId)
        return {
          ok: true,
          message: `Subtask "${opts.subtaskTitle}" ${opts.subtaskCompleted === false ? 'unticked' : 'ticked'} on #${opts.ticketNumber}.`
        }
      }

      if (!wrote) {
        return {
          ok: false,
          error: 'nothing to write — eunomia_ticket writes via title/description/priority/doc_path/position/status/archive, a subtasks array, or subtask_title ops. For state use eunomia_digest; for rows use eunomia_bulk.'
        }
      }
      return { ok: true, message: `Ticket #${opts.ticketNumber} updated — every field you passed landed.` }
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
  }): { ok: boolean; number?: number; prefix?: string; born?: number; error?: string } {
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
      let born = 0
      let pos = Number(this.q('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id = ?', ticketId)[0].n)
      for (const st of opts.subtasks ?? []) {
        const t = st.trim()
        if (!t) continue
        this.db
          .prepare(
            'INSERT INTO subtasks (id, ticket_id, title, completed, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)'
          )
          .run(randomUUID(), ticketId, t, pos, now, now)
        pos += 1
        born += 1
      }
      return { ok: true, number, prefix: String(project.prefix), born }
    } catch (err) {
      console.error('[eunomia] ticket create failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** CRN-45 — the ONLY door to project writes: create / edit / archive.
   *  Archive is a lifecycle flag, not a death: archived projects leave the
   *  daily pulls; rows never die. Mirrors server.mjs projectWrite(). */
  projectWrite(opts: {
    create?: boolean
    project?: string
    name?: string
    folder?: string
    status?: string
    archive?: boolean
  }): string {
    try {
      if (!this.db) return 'Eunomia error: eunomia unavailable'
      if (opts.create === true) {
        const prefix = String(opts.project ?? '').trim().toUpperCase()
        if (!prefix) return 'Create needs a project prefix — pass project (the prefix, e.g. CRN) and name.'
        const name = String(opts.name ?? '').trim()
        if (!name) return 'Create needs a name — a project without a name is a rumour.'
        if (this.findProject(prefix)) {
          return `Project ${prefix} already exists — to edit it, pass project + the fields to change (name, folder, status); to read it, use eunomia_digest.`
        }
        const folder = String(opts.folder ?? '').trim() || prefix
        const ts = new Date().toISOString()
        this.db
          .prepare(
            'INSERT INTO projects (id, prefix, name, folder, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          )
          .run(randomUUID(), prefix, name, folder, 'active', ts, ts)
        return `Project ${prefix} created in the record (folder: ${folder}).`
      }
      const project = opts.project ? this.findProject(opts.project) : undefined
      if (!project) {
        return `No project with prefix ${opts.project ?? '(none given)'}. To create one, pass create:true with project (prefix) and name.`
      }
      const sets: string[] = []
      const params: unknown[] = []
      if (opts.name !== undefined) {
        const n = String(opts.name).trim()
        if (!n) return 'name cannot be empty.'
        sets.push('name = ?')
        params.push(n)
      }
      if (opts.folder !== undefined) {
        const f = String(opts.folder).trim()
        if (!f) return 'folder cannot be empty.'
        sets.push('folder = ?')
        params.push(f)
      }
      if (opts.status !== undefined) {
        if (!['active', 'archived'].includes(opts.status)) {
          return `Bad status "${opts.status}" — use active or archived. (Archived leaves the daily pulls; rows never die.)`
        }
        sets.push('status = ?')
        params.push(opts.status)
      }
      if (opts.archive === true) {
        sets.push("status = 'archived'")
      } else if (opts.archive === false) {
        sets.push("status = 'active'")
      }
      if (!sets.length) {
        return 'eunomia_project writes via name, folder, status, or archive — nothing was given. To create, pass create:true with project + name.'
      }
      this.db
        .prepare(`UPDATE projects SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...params, new Date().toISOString(), project.id)
      return opts.archive === true
        ? `Project ${project.prefix} archived — it leaves the daily pulls; rows never die.`
        : `Project ${project.prefix} updated.`
    } catch (err) {
      console.error('[eunomia] project write failed:', err)
      return `Eunomia error: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  /** CRN-45 — filtered reads over the record, mirrored verb for verb with
   *  server.mjs bulk(): table rows, ticket scoping, include_archived, and a
   *  `query` regex path that REPLACES table (cross-board search, archived
   *  excluded). Returns the SAME strings the MCP door returns — parity law. */
  bulk(opts: {
    table?: string
    project?: string
    status?: string
    completed?: boolean
    kind?: string
    ticket?: number
    includeArchived?: boolean
    query?: string
    order?: string
    limit?: number
  }): string {
    try {
      if (!this.db) return 'Eunomia error: eunomia unavailable'
      if (opts.query !== undefined && String(opts.query).trim() !== '') return this.search(opts)
      const project = opts.project ? this.findProject(opts.project) : undefined
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500)
      const q = (sql: string, ...params: unknown[]): Row[] =>
        this.db!.prepare(sql).all(...params) as Row[]
      if (opts.table === 'tickets') {
        if (!project) return 'Specify an existing project prefix.'
        const ORDER_CLAUSES: Record<string, string> = {
          number_asc: 'number ASC',
          number_desc: 'number DESC',
          created_asc: 'created_at ASC',
          created_desc: 'created_at DESC'
        }
        if (opts.order !== undefined && !(opts.order in ORDER_CLAUSES)) {
          return `Bad order "${opts.order}" — use number_asc, number_desc, created_asc, or created_desc.`
        }
        const order = (opts.order !== undefined ? ORDER_CLAUSES[opts.order] : undefined) ?? ORDER_CLAUSES.number_asc
        const includeArchived = opts.includeArchived === true ? 1 : 0
        const rows = q(
          `SELECT number, title, status, priority, archived, doc_path, created_at, updated_at FROM tickets
           WHERE project_id = ? AND (? IS NULL OR status = ?) AND (archived = 0 OR ? = 1) ORDER BY ${order} LIMIT ?`,
          project.id,
          opts.status ?? null,
          opts.status ?? null,
          includeArchived,
          limit
        )
        return JSON.stringify(rows, null, 1)
      }
      if (opts.table === 'subtasks') {
        if (!project) return 'Specify an existing project prefix.'
        const ticketNum = typeof opts.ticket === 'number' ? opts.ticket : null
        const completedParam = opts.completed === undefined ? null : opts.completed ? 1 : 0
        const rows = q(
          `SELECT s.id, t.number AS ticket, s.title, s.completed, s.position
           FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
           WHERE t.project_id = ? AND (? IS NULL OR s.completed = ?) AND t.archived = 0
             AND (? IS NULL OR t.number = ?) ORDER BY s.position LIMIT ?`,
          project.id,
          completedParam,
          completedParam,
          ticketNum,
          ticketNum,
          limit
        )
        return JSON.stringify(rows, null, 1)
      }
      if (opts.table === 'receipts') {
        if (!project) return 'Specify an existing project prefix.'
        const ticketNum = typeof opts.ticket === 'number' ? opts.ticket : null
        const rows = q(
          `SELECT r.id, r.kind, r.summary, r.created_at, t.number AS ticket
           FROM receipts r LEFT JOIN tickets t ON r.ticket_id = t.id
           WHERE r.project_id = ? AND (? IS NULL OR r.kind = ?) AND (? IS NULL OR t.number = ?)
           ORDER BY r.id DESC LIMIT ?`,
          project.id,
          opts.kind ?? null,
          opts.kind ?? null,
          ticketNum,
          ticketNum,
          limit
        )
        return JSON.stringify(rows, null, 1)
      }
      return `Unknown table "${opts.table}" — use tickets, subtasks, or receipts. For cross-board search, pass query instead.`
    } catch (err) {
      console.error('[eunomia] bulk read failed:', err)
      return `Eunomia error: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  /** regex search across ticket titles+descriptions and subtask titles —
   *  all projects by default, archived excluded (director ruling 2027-01-01).
   *  Mirrors server.mjs search(). */
  private search(opts: {
    project?: string
    query?: string
    limit?: number
  }): string {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500)
    let re: RegExp
    try {
      re = new RegExp(String(opts.query), 'i')
    } catch (err) {
      return `Bad query "${opts.query}" — not a valid regex: ${err instanceof Error ? err.message : String(err)}`
    }
    if (opts.project && !this.findProject(opts.project)) {
      return `No project with prefix ${opts.project}.`
    }
    const pFilter = opts.project ? 'AND p.prefix = ?' : ''
    const pParams: unknown[] = opts.project ? [String(opts.project).toUpperCase()] : []
    const q = (sql: string, ...params: unknown[]): Row[] =>
      this.db!.prepare(sql).all(...params) as Row[]
    const tickets = q(
      `SELECT p.prefix, t.number, t.title, t.status, t.priority, t.description
       FROM tickets t JOIN projects p ON p.id = t.project_id
       WHERE p.status != 'archived' AND t.archived = 0 ${pFilter}`,
      ...pParams
    ).filter((t) => re.test(String(t.title)) || re.test(String(t.description ?? '')))
    const subtasks = q(
      `SELECT p.prefix, t.number AS ticket, s.title, s.completed
       FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
       JOIN projects p ON p.id = t.project_id
       WHERE p.status != 'archived' AND t.archived = 0 ${pFilter}`,
      ...pParams
    ).filter((s) => re.test(String(s.title)))
    return JSON.stringify(
      {
        query: String(opts.query),
        ticketMatches: tickets.slice(0, limit),
        subtaskMatches: subtasks.slice(0, limit)
      },
      null,
      1
    )
  }

  /** CRN-45 ruling: position-set + auto-renumber — move one subtask to a
   *  position (0/negative = front of the line), then renumber the whole
   *  ticket sequentially. Ties are impossible; the bug-jump case is the
   *  founding scenario. Mirrors server.mjs moveSubtask(). */
  private moveSubtask(ticketId: string, matchId: string, pos: number): boolean {
    if (!this.db) return false
    const rows = this.q(
      'SELECT id FROM subtasks WHERE ticket_id = ? ORDER BY position ASC, rowid ASC',
      ticketId
    ).map((r) => String(r.id))
    const idx = rows.indexOf(matchId)
    if (idx < 0) return false
    rows.splice(idx, 1)
    const target = Math.min(Math.max(pos < 0 ? 0 : pos, 0), rows.length)
    rows.splice(target, 0, matchId)
    const now = new Date().toISOString()
    rows.forEach((id, i) => {
      this.db!
        .prepare('UPDATE subtasks SET position = ?, updated_at = ? WHERE id = ?')
        .run(i, now, id)
    })
    return true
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

  /**
   * CRN-22 — the morning brief's data legs, one bundle, one query set.
   * Read-only: the verbs-are-the-only-door law governs WRITES; this is a
   * reader for the brief generator. Lean rows only — the detail lives in the
   * project folders, never in the brief.
   */
  briefLegs(sinceIso: string): {
    overnight: Array<{ kind: string; summary: string; project: string }>
    activeProjects: Array<{ name: string; count: number; latest: string }>
    relevant: Array<{ title: string; project: string; priority: string; status: string }>
    newest: { title: string; project: string; createdAt: string } | null
    oldest: { title: string; project: string; createdAt: string } | null
    parked: string[]
  } {
    if (!this.db) {
      return { overnight: [], activeProjects: [], relevant: [], newest: null, oldest: null, parked: [] }
    }
    const rows = (sql: string, ...params: unknown[]): Row[] =>
      this.db!.prepare(sql).all(...params) as Row[]

    const overnight = rows(
      `SELECT r.kind, r.summary, p.name AS project
       FROM receipts r JOIN projects p ON p.id = r.project_id
       WHERE r.created_at >= ?
       ORDER BY r.created_at DESC LIMIT 12`,
      sinceIso
    ).map((r) => ({ kind: String(r.kind), summary: String(r.summary), project: String(r.project) }))

    const activeProjects = rows(
      `SELECT p.id, p.name, COUNT(*) AS n, MAX(r.created_at) AS latest_at
       FROM receipts r JOIN projects p ON p.id = r.project_id
       WHERE r.created_at >= ?
       GROUP BY p.id ORDER BY n DESC, latest_at DESC LIMIT 2`,
      sinceIso
    ).map((p) => {
      const latest = rows(
        `SELECT summary FROM receipts WHERE project_id = ? ORDER BY created_at DESC LIMIT 1`,
        Number(p.id)
      )
      return {
        name: String(p.name),
        count: Number(p.n),
        latest: latest.length ? String(latest[0].summary) : ''
      }
    })

    const relevant = rows(
      `SELECT t.title, p.name AS project, t.priority, t.status
       FROM tickets t JOIN projects p ON p.id = t.project_id
       WHERE t.status != 'done' AND (t.status = 'in_progress' OR t.priority = 'high')
       ORDER BY (t.status = 'in_progress') DESC, t.updated_at DESC LIMIT 3`
    ).map((t) => ({
      title: String(t.title),
      project: String(t.project),
      priority: String(t.priority),
      status: String(t.status)
    }))

    const newestRow = rows(
      `SELECT t.title, p.name AS project, t.created_at
       FROM tickets t JOIN projects p ON p.id = t.project_id
       ORDER BY t.created_at DESC LIMIT 1`
    )
    const oldestRow = rows(
      `SELECT t.title, p.name AS project, t.created_at
       FROM tickets t JOIN projects p ON p.id = t.project_id
       WHERE t.status != 'done'
       ORDER BY t.created_at ASC LIMIT 1`
    )

    // WAITING ON DIRECTOR — the convention documented in the CRN-22 build
    // plan: a ticket parks here when its title or description carries the
    // marker, or when an "Alan-eyes" subtask sits uncompleted. Cap 3.
    const parkedTickets = rows(
      `SELECT p.name AS project, t.title FROM tickets t JOIN projects p ON p.id = t.project_id
       WHERE t.status != 'done'
         AND (t.title LIKE '%WAITING ON DIRECTOR%' OR t.description LIKE '%WAITING ON DIRECTOR%'
              OR t.description LIKE '%awaiting sign-off%' OR t.description LIKE '%pending ruling%')
       LIMIT 3`
    ).map((t) => `${String(t.project)}: ${String(t.title)}`)
    const parkedSubtasks = rows(
      `SELECT p.name AS project, s.title FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
       JOIN projects p ON p.id = t.project_id
       WHERE s.completed = 0 AND s.title LIKE '%Alan-eyes%'
       LIMIT 3`
    ).map((s) => `${String(s.project)}: ${String(s.title)} (director-eyes leg)`)

    const toTicket = (r: Row[]) =>
      r.length
        ? { title: String(r[0].title), project: String(r[0].project), createdAt: String(r[0].created_at) }
        : null

    return {
      overnight,
      activeProjects,
      relevant,
      newest: toTicket(newestRow),
      oldest: toTicket(oldestRow),
      parked: [...parkedTickets, ...parkedSubtasks].slice(0, 3)
    }
  }

  close(): void {
    this.db?.close()
    this.db = null
  }
}