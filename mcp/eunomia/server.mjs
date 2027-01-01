#!/usr/bin/env node
/**
 * Eunomia MCP server (CRN-18 M1, CRN-45 full surface) — the door for agents
 * into the house of record. Standalone Node, stdio JSON-RPC, zero
 * dependencies. Shares databases\eunomia.db with Cronus via WAL.
 *
 * CRN-45 law (2027-01-01): FULL SELF-SERVICE — every row type we read is a
 * row we can write, through both doors, no DB surgery ever again.
 *   eunomia_digest   one call = full project state from rows, zero doc reads
 *   eunomia_bulk     filtered reads + ticket scope + regex search
 *   eunomia_project  create / edit / archive projects (archive-only lifecycle)
 *   eunomia_ticket   create + edit EVERY field + full subtask lifecycle
 *   eunomia_receipt  write ONE concise-sentence receipt (immutable)
 * Error law: every refusal names the next move. "Updated" must never mean
 * "ignored". Parity law: the in-process twin (EunomiaService/eunomiaTools)
 * exposes the IDENTICAL surface — same build, same battery.
 */
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

const root = join(dirname(dirname(dirname(fileURLToPath(import.meta.url))))) // repo root (mcp/eunomia/ is two deep)
const dbPath = join(root, 'databases', 'eunomia.db')
const db = new DatabaseSync(dbPath)

// ── guarded migration (CRN-45): tickets.archived, additive, idempotent ──
{
  const cols = db.prepare('PRAGMA table_info(tickets)').all()
  if (!cols.some((c) => c.name === 'archived')) {
    db.exec('ALTER TABLE tickets ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
  }
}

const now = () => new Date().toISOString()
const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi)

// ── verb implementations ────────────────────────────────────────────────

function findProject(prefix) {
  return prefix
    ? db.prepare('SELECT * FROM projects WHERE prefix = ?').get(String(prefix).toUpperCase())
    : null
}

function digest(args) {
  const out = []
  const explicit = Boolean(args.project)
  const projects = explicit
    ? [findProject(args.project)].filter(Boolean)
    : db.prepare("SELECT * FROM projects WHERE status != 'archived' ORDER BY prefix").all()
  if (!projects.length) {
    return args.project
      ? `No project with prefix ${args.project}. To create one, use eunomia_project with create:true.`
      : 'Eunomia is empty — no projects yet. To create one, use eunomia_project with create:true.'
  }
  for (const p of projects) {
    const tickets = db
      .prepare(
        `SELECT number, title, status, priority, doc_path, created_at, updated_at FROM tickets
         WHERE project_id = ? AND archived = 0 ORDER BY number`
      )
      .all(p.id)
    const receiptCount = db
      .prepare('SELECT COUNT(*) AS n FROM receipts WHERE project_id = ?')
      .get(p.id).n
    const lastReceipts = db
      .prepare('SELECT kind, summary, created_at FROM receipts WHERE project_id = ? ORDER BY id DESC LIMIT 5')
      .all(p.id)
    const openSubtasks = db
      .prepare(
        `SELECT COUNT(*) AS n FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
         WHERE t.project_id = ? AND s.completed = 0 AND t.archived = 0`
      )
      .get(p.id).n
    out.push({
      project: {
        prefix: p.prefix,
        name: p.name,
        // migrated projects keep their EXISTING doc home (absolute path);
        // born projects live under eunomia\
        folder: /^[A-Za-z]:[\\/]/.test(String(p.folder)) ? String(p.folder) : `eunomia\\${p.folder}`,
        status: p.status
      },
      docs: 'six-doc scaffold + ticket docs live in the project folder above',
      tickets,
      openSubtasks,
      receiptCount,
      lastReceipts
    })
  }
  return JSON.stringify(out, null, 1)
}

/** regex search across ticket titles+descriptions and subtask titles —
 *  all projects by default, archived excluded (director ruling 2027-01-01) */
function search(args) {
  const limit = clamp(args.limit ?? 50, 1, 500)
  let re
  try {
    re = new RegExp(String(args.query), 'i')
  } catch (err) {
    return `Bad query "${args.query}" — not a valid regex: ${err instanceof Error ? err.message : String(err)}`
  }
  if (args.project && !findProject(args.project)) {
    return `No project with prefix ${args.project}.`
  }
  const pFilter = args.project ? 'AND p.prefix = ?' : ''
  const pParams = args.project ? [String(args.project).toUpperCase()] : []
  const tickets = db
    .prepare(
      `SELECT p.prefix, t.number, t.title, t.status, t.priority, t.description
       FROM tickets t JOIN projects p ON p.id = t.project_id
       WHERE p.status != 'archived' AND t.archived = 0 ${pFilter}`
    )
    .all(...pParams)
    .filter((t) => re.test(String(t.title)) || re.test(String(t.description ?? '')))
  const subtasks = db
    .prepare(
      `SELECT p.prefix, t.number AS ticket, s.title, s.completed
       FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
       JOIN projects p ON p.id = t.project_id
       WHERE p.status != 'archived' AND t.archived = 0 ${pFilter}`
    )
    .all(...pParams)
    .filter((s) => re.test(String(s.title)))
  return JSON.stringify(
    {
      query: String(args.query),
      ticketMatches: tickets.slice(0, limit),
      subtaskMatches: subtasks.slice(0, limit)
    },
    null,
    1
  )
}

function bulk(args) {
  if (args.query !== undefined && String(args.query).trim() !== '') return search(args)
  const project = findProject(args.project)
  const limit = clamp(args.limit ?? 50, 1, 500)
  if (args.table === 'tickets') {
    if (!project) return 'Specify an existing project prefix.'
    const ORDER_CLAUSES = {
      number_asc: 'number ASC',
      number_desc: 'number DESC',
      created_asc: 'created_at ASC',
      created_desc: 'created_at DESC'
    }
    if (args.order !== undefined && !(args.order in ORDER_CLAUSES)) {
      return `Bad order "${args.order}" — use number_asc, number_desc, created_asc, or created_desc.`
    }
    const order = ORDER_CLAUSES[args.order] ?? ORDER_CLAUSES.number_asc
    const includeArchived = args.include_archived === true ? 1 : 0
    const rows = db
      .prepare(
        `SELECT number, title, status, priority, archived, doc_path, created_at, updated_at FROM tickets
         WHERE project_id = ? AND (? IS NULL OR status = ?) AND (archived = 0 OR ? = 1) ORDER BY ${order} LIMIT ?`
      )
      .all(project.id, args.status ?? null, args.status ?? null, includeArchived, limit)
    return JSON.stringify(rows, null, 1)
  }
  if (args.table === 'subtasks') {
    if (!project) return 'Specify an existing project prefix.'
    const ticketNum = typeof args.ticket === 'number' ? args.ticket : null
    const rows = db
      .prepare(
        `SELECT s.id, t.number AS ticket, s.title, s.completed, s.position
         FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
         WHERE t.project_id = ? AND (? IS NULL OR s.completed = ?) AND t.archived = 0
           AND (? IS NULL OR t.number = ?) ORDER BY s.position LIMIT ?`
      )
      .all(project.id, args.completed === undefined ? null : args.completed ? 1 : 0, args.completed === undefined ? null : args.completed ? 1 : 0, ticketNum, ticketNum, limit)
    return JSON.stringify(rows, null, 1)
  }
  if (args.table === 'receipts') {
    if (!project) return 'Specify an existing project prefix.'
    const ticketNum = typeof args.ticket === 'number' ? args.ticket : null
    const rows = db
      .prepare(
        `SELECT r.id, r.kind, r.summary, r.created_at, t.number AS ticket
         FROM receipts r LEFT JOIN tickets t ON r.ticket_id = t.id
         WHERE r.project_id = ? AND (? IS NULL OR r.kind = ?) AND (? IS NULL OR t.number = ?)
         ORDER BY r.id DESC LIMIT ?`
      )
      .all(project.id, args.kind ?? null, args.kind ?? null, ticketNum, ticketNum, limit)
    return JSON.stringify(rows, null, 1)
  }
  return `Unknown table "${args.table}" — use tickets, subtasks, or receipts. For cross-board search, pass query instead.`
}

function receipt(args) {
  const project = findProject(args.project)
  if (!project) return `No project with prefix ${args.project}.`
  if (!args.summary || !String(args.summary).trim()) return 'A receipt is ONE concise sentence. summary is required.'
  let ticketId = null
  if (args.ticket_number !== undefined && args.ticket_number !== null) {
    const t = db
      .prepare('SELECT id FROM tickets WHERE project_id = ? AND number = ?')
      .get(project.id, args.ticket_number)
    if (!t) return `No ticket #${args.ticket_number} in project ${project.prefix}.`
    ticketId = t.id
  }
  const kind = args.kind ?? 'event'
  const info = db
    .prepare(
      'INSERT INTO receipts (project_id, ticket_id, kind, summary, doc_path, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(project.id, ticketId, kind, String(args.summary).trim(), args.doc_path ?? '', now())
  return `Receipt #${info.lastInsertRowid} recorded for ${project.prefix}${ticketId ? ` ticket #${args.ticket_number}` : ''}: ${String(args.summary).trim()}`
}

function projectWrite(args) {
  if (args.create === true) {
    const prefix = String(args.project ?? '').trim().toUpperCase()
    if (!prefix) return 'Create needs a project prefix — pass project (the prefix, e.g. CRN) and name.'
    const name = String(args.name ?? '').trim()
    if (!name) return 'Create needs a name — a project without a name is a rumour.'
    if (findProject(prefix)) {
      return `Project ${prefix} already exists — to edit it, pass project + the fields to change (name, folder, status); to read it, use eunomia_digest.`
    }
    const folder = String(args.folder ?? '').trim() || prefix
    const id = randomUUID()
    const ts = now()
    db.prepare(
      'INSERT INTO projects (id, prefix, name, folder, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(id, prefix, name, folder, 'active', ts, ts)
    return `Project ${prefix} created in the record (folder: ${folder}).`
  }
  const project = findProject(args.project)
  if (!project) {
    return `No project with prefix ${args.project ?? '(none given)'}. To create one, pass create:true with project (prefix) and name.`
  }
  const sets = []
  const params = []
  if (args.name !== undefined) {
    const n = String(args.name).trim()
    if (!n) return 'name cannot be empty.'
    sets.push('name = ?')
    params.push(n)
  }
  if (args.folder !== undefined) {
    const f = String(args.folder).trim()
    if (!f) return 'folder cannot be empty.'
    sets.push('folder = ?')
    params.push(f)
  }
  if (args.status !== undefined) {
    if (!['active', 'archived'].includes(args.status)) {
      return `Bad status "${args.status}" — use active or archived. (Archived leaves the daily pulls; rows never die.)`
    }
    sets.push('status = ?')
    params.push(args.status)
  }
  if (args.archive === true) {
    sets.push("status = 'archived'")
  } else if (args.archive === false) {
    sets.push("status = 'active'")
  }
  if (!sets.length) {
    return 'eunomia_project writes via name, folder, status, or archive — nothing was given. To create, pass create:true with project + name.'
  }
  db.prepare(`UPDATE projects SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, now(), project.id)
  return args.archive === true
    ? `Project ${project.prefix} archived — it leaves the daily pulls; rows never die.`
    : `Project ${project.prefix} updated.`
}

function ticketCreate(args) {
  const project = findProject(args.project)
  if (!project) {
    return `No project with prefix ${args.project ?? '(none given)'}. To create the project first, use eunomia_project with create:true.`
  }
  const title = String(args.title ?? '').trim()
  if (!title) return 'Empty title — a ticket without a name is a rumour.'
  const priority = args.priority ?? 'medium'
  if (!['low', 'medium', 'high'].includes(priority)) {
    return `Bad priority "${priority}" — use low, medium, or high.`
  }
  const max = db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM tickets WHERE project_id = ?').get(project.id).n
  const ticketId = randomUUID()
  const ts = now()
  const number = Number(max) + 1
  db.prepare(
    'INSERT INTO tickets (id, project_id, number, title, status, priority, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(ticketId, project.id, number, title, 'todo', priority, String(args.description ?? '').trim(), ts, ts)
  let born = 0
  let pos = db.prepare('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id = ?').get(ticketId).n
  for (const st of Array.isArray(args.subtasks) ? args.subtasks : []) {
    const t = String(st).trim()
    if (!t) continue
    db.prepare(
      'INSERT INTO subtasks (id, ticket_id, title, completed, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)'
    ).run(randomUUID(), ticketId, t, pos, ts, ts)
    pos += 1
    born += 1
  }
  return `Ticket ${project.prefix}-${number} created in the record${born ? ` with ${born} subtasks` : ''}.`
}

/** move one subtask to a position (0/negative = front of the line), then
 *  renumber the whole ticket sequentially — ties are impossible (CRN-45
 *  ruling: the bug-jump case is the founding scenario) */
function moveSubtask(ticketId, matchId, pos) {
  const rows = db
    .prepare('SELECT id FROM subtasks WHERE ticket_id = ? ORDER BY position ASC, rowid ASC')
    .all(ticketId)
    .map((r) => String(r.id))
  const idx = rows.indexOf(matchId)
  if (idx < 0) return false
  rows.splice(idx, 1)
  const target = clamp(pos < 0 ? 0 : pos, 0, rows.length)
  rows.splice(target, 0, matchId)
  const ts = now()
  rows.forEach((id, i) => {
    db.prepare('UPDATE subtasks SET position = ?, updated_at = ? WHERE id = ?').run(i, ts, id)
  })
  return true
}

function ticketWrite(args) {
  const project = findProject(args.project)
  if (!project) {
    return `No project with prefix ${args.project ?? '(none given)'}. To create the project first, use eunomia_project with create:true.`
  }
  const ticket = db
    .prepare('SELECT id, number FROM tickets WHERE project_id = ? AND number = ?')
    .get(project.id, args.ticket_number)
  if (!ticket) {
    return `No ticket #${args.ticket_number} in project ${project.prefix}. To create one, pass create:true with title.`
  }
  const ticketId = String(ticket.id)
  const ts = now()
  let wrote = false

  // ── ticket field edits (CRN-45: "updated" must never mean "ignored") ──
  const sets = []
  const params = []
  if (args.title !== undefined) {
    const t = String(args.title).trim()
    if (!t) return 'title cannot be empty — a ticket without a name is a rumour.'
    sets.push('title = ?')
    params.push(t)
  }
  if (args.description !== undefined) {
    sets.push('description = ?')
    params.push(String(args.description))
  }
  if (args.priority !== undefined) {
    if (!['low', 'medium', 'high'].includes(args.priority)) {
      return `Bad priority "${args.priority}" — use low, medium, or high.`
    }
    sets.push('priority = ?')
    params.push(args.priority)
  }
  if (args.doc_path !== undefined) {
    sets.push('doc_path = ?')
    params.push(String(args.doc_path))
  }
  if (args.position !== undefined) {
    sets.push('position = ?')
    params.push(Number(args.position))
  }
  if (args.status !== undefined) {
    if (!['todo', 'in_progress', 'done'].includes(args.status)) {
      return `Bad status "${args.status}" — use todo, in_progress, or done. To archive the ticket, pass archive:true.`
    }
    sets.push('status = ?')
    params.push(args.status)
  }
  if (args.archive !== undefined) {
    sets.push('archived = ?')
    params.push(args.archive ? 1 : 0)
  }
  if (sets.length) {
    db.prepare(`UPDATE tickets SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, ts, ticketId)
    wrote = true
  }

  // ── subtask batch create (Ticket-Sync: new work gets a box the moment
  //    it is ruled on — mid-build, not only at birth) ──
  if (Array.isArray(args.subtasks) && args.subtasks.length) {
    let pos = db.prepare('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id = ?').get(ticketId).n
    for (const st of args.subtasks) {
      const t = String(st).trim()
      if (!t) continue
      db.prepare(
        'INSERT INTO subtasks (id, ticket_id, title, completed, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)'
      ).run(randomUUID(), ticketId, t, pos, ts, ts)
      pos += 1
      wrote = true
    }
  }

  // ── subtask lifecycle by exact title ──
  if (args.subtask_title !== undefined) {
    const matches = db
      .prepare('SELECT id, title FROM subtasks WHERE ticket_id = ? AND title = ?')
      .all(ticketId, args.subtask_title)
    if (matches.length === 0) {
      return `No subtask titled "${args.subtask_title}" on #${args.ticket_number}. To add one, pass a subtasks array with the title.`
    }
    if (matches.length > 1) {
      return `"${args.subtask_title}" matches ${matches.length} subtasks — ambiguous, refusing to guess.`
    }
    const subId = String(matches[0].id)
    if (args.subtask_delete === true) {
      db.prepare('DELETE FROM subtasks WHERE id = ?').run(subId)
      return `Subtask "${args.subtask_title}" deleted from #${args.ticket_number}.`
    }
    if (args.subtask_new_title !== undefined) {
      const nt = String(args.subtask_new_title).trim()
      if (!nt) return 'subtask_new_title cannot be empty.'
      const dup = db
        .prepare('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id = ? AND title = ? AND id != ?')
        .get(ticketId, nt, subId).n
      if (dup > 0) return `Another subtask is already titled "${nt}" — renaming would create an ambiguity. Refusing.`
      db.prepare('UPDATE subtasks SET title = ?, updated_at = ? WHERE id = ?').run(nt, ts, subId)
      return `Subtask renamed to "${nt}" on #${args.ticket_number}.`
    }
    if (args.subtask_position !== undefined) {
      if (!moveSubtask(ticketId, subId, Number(args.subtask_position))) {
        return `Subtask "${args.subtask_title}" vanished mid-move — refusing to guess.`
      }
      return `Subtask "${args.subtask_title}" moved to position ${args.subtask_position} (ticket renumbered, no ties).`
    }
    // legacy path: bare tick/untick
    db.prepare('UPDATE subtasks SET completed = ?, updated_at = ? WHERE id = ?').run(
      args.subtask_completed === false ? 0 : 1,
      ts,
      subId
    )
    return `Subtask "${args.subtask_title}" ${args.subtask_completed === false ? 'unticked' : 'ticked'} on #${args.ticket_number}.`
  }

  if (!wrote) {
    return 'eunomia_ticket writes via title/description/priority/doc_path/position/status/archive, a subtasks array, or subtask_title ops — nothing was given. For state use eunomia_digest; for rows use eunomia_bulk. Never invent rows you did not receive.'
  }
  return `Ticket #${args.ticket_number} updated — every field you passed landed.`
}

// ── tool surface ────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'eunomia_digest',
    description:
      'One call = full project state from the record: project rows, tickets with statuses, open subtask count, receipt counts and the last receipts, plus where the docs live. No doc reads. Archived projects and tickets are excluded from daily pulls. Omit project for every project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project prefix (CRN, SHOW...). Omit for all projects.' }
      }
    }
  },
  {
    name: 'eunomia_bulk',
    description:
      'Filtered reads over the record: table = tickets | subtasks | receipts, optional project prefix, optional status (tickets) / completed (subtasks) / kind (receipts) filter, optional ticket number (scopes subtasks/receipts to one ticket), optional include_archived (tickets), optional limit (default 50). For cross-board search pass query (regex) INSTEAD of table — it searches ticket titles, descriptions, and subtask titles across all projects, archived excluded.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', enum: ['tickets', 'subtasks', 'receipts'] },
        project: { type: 'string' },
        status: { type: 'string', description: 'tickets only: todo | in_progress | done' },
        completed: { type: 'boolean', description: 'subtasks only' },
        kind: { type: 'string', description: 'receipts only: event | battery | commit | decision | bug | close' },
        ticket: { type: 'number', description: 'scope subtasks/receipts to one ticket number' },
        include_archived: { type: 'boolean', description: 'tickets only: true = include archived rows (default false)' },
        query: { type: 'string', description: 'regex search across titles/descriptions/subtasks — instead of table' },
        order: {
          type: 'string',
          enum: ['number_asc', 'number_desc', 'created_asc', 'created_desc'],
          description: 'tickets only: sort order (default number_asc).'
        },
        limit: { type: 'number' }
      },
      required: ['table']
    }
  },
  {
    name: 'eunomia_project',
    description:
      'The ONLY door to project writes. CREATE: pass create:true with project (the prefix, e.g. CRN) and name (folder optional, defaults to prefix). EDIT: pass project + any of name, folder, status (active|archived). ARCHIVE: pass project + archive:true — archived leaves the daily pulls; rows never die.',
    inputSchema: {
      type: 'object',
      properties: {
        create: { type: 'boolean', description: 'true = create a new project (needs project prefix + name)' },
        project: { type: 'string', description: 'Project prefix (e.g. CRN)' },
        name: { type: 'string' },
        folder: { type: 'string', description: 'Doc home; defaults to the prefix' },
        status: { type: 'string', enum: ['active', 'archived'] },
        archive: { type: 'boolean', description: 'true = archive, false = unarchive' }
      },
      required: ['project']
    }
  },
  {
    name: 'eunomia_ticket',
    description:
      'The ONLY door to ticket writes — never touch the database with raw SQL. CREATE: pass create:true with title (plus optional priority, description, subtasks array) — the number is assigned (max+1). EDIT: pass ticket_number with ANY of title, description, priority, doc_path, position, status (todo|in_progress|done), archive (true/false) — every field you pass lands, or the door says so. SUBTASKS: subtasks array adds boxes mid-build; subtask_title (exact, unique) with subtask_completed (tick/untick), subtask_new_title (rename), subtask_delete, or subtask_position (0/negative = front, ticket renumbers automatically — the bug-jump move).',
    inputSchema: {
      type: 'object',
      properties: {
        create: { type: 'boolean', description: 'true = create (title required)' },
        project: { type: 'string' },
        ticket_number: { type: 'number', description: 'Omit when creating' },
        title: { type: 'string', description: 'Create: the new ticket title. Edit: rename.' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'default medium at create' },
        description: { type: 'string', description: 'concise pointer text, never the wiki' },
        doc_path: { type: 'string', description: 'pointer to the full story doc' },
        position: { type: 'number' },
        subtasks: { type: 'array', items: { type: 'string' }, description: 'subtask titles to add, born unticked' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'done'] },
        archive: { type: 'boolean', description: 'true = archive the ticket, false = restore' },
        subtask_title: { type: 'string', description: 'Exact subtask title to act on' },
        subtask_completed: { type: 'boolean', description: 'false = untick (default true)' },
        subtask_new_title: { type: 'string', description: 'rename the subtask matched by subtask_title' },
        subtask_delete: { type: 'boolean', description: 'true = delete the subtask matched by subtask_title' },
        subtask_position: { type: 'number', description: 'move the subtask to this position; 0 or negative = front; ticket renumbers automatically' }
      },
      required: ['project']
    }
  },
  {
    name: 'eunomia_receipt',
    description:
      'Write ONE concise-sentence receipt into the record — the same session it happened. Receipts are immutable: corrections are new receipts. kind: event | battery | commit | decision | bug | close. Ticket number optional.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project prefix' },
        ticket_number: { type: 'number', description: 'Optional ticket number within the project' },
        kind: { type: 'string', enum: ['event', 'battery', 'commit', 'decision', 'bug', 'close'] },
        summary: { type: 'string', description: 'ONE concise sentence' },
        doc_path: { type: 'string', description: 'Optional pointer to the full story' }
      },
      required: ['project', 'summary']
    }
  }
]

function handleToolCall(name, args) {
  try {
    const a = args ?? {}
    if (name === 'eunomia_digest') return digest(a)
    if (name === 'eunomia_bulk') return bulk(a)
    if (name === 'eunomia_receipt') return receipt(a)
    if (name === 'eunomia_project') return projectWrite(a)
    if (name === 'eunomia_ticket') {
      const creating =
        a.create === true || (typeof a.title === 'string' && a.ticket_number === undefined && a.subtask_title === undefined)
      return creating ? ticketCreate(a) : ticketWrite(a)
    }
    return `Unknown tool ${name}`
  } catch (err) {
    return `Eunomia error: ${err instanceof Error ? err.message : String(err)}`
  }
}

// ── stdio JSON-RPC loop ─────────────────────────────────────────────────

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue // non-JSON noise on the wire is ignored, never fatal
    }
    const { id, method, params } = msg
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'eunomia', version: '0.2.0' }
        }
      })
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    } else if (method === 'tools/call') {
      const text = handleToolCall(params?.name, params?.arguments)
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
    } else if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
    // notifications (no id) get no reply
  }
})

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}