#!/usr/bin/env node
/**
 * Eunomia MCP server (CRN-18 M1) — the door for agents into the house of
 * record. Standalone Node, stdio JSON-RPC, zero dependencies. Shares
 * databases\eunomia.db with Cronus via WAL.
 *
 * FEW VERBS, MANY SKILLS law: three verbs only —
 *   eunomia_digest   one call = full project state from rows, zero doc reads
 *   eunomia_bulk     filtered reads over tickets / subtasks / receipts
 *   eunomia_receipt  write ONE concise-sentence receipt (the record side)
 * Everything else is a skill's judgment, not a verb.
 */
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

const root = join(dirname(dirname(dirname(fileURLToPath(import.meta.url))))) // repo root (mcp/eunomia/ is two deep)
const dbPath = join(root, 'databases', 'eunomia.db')
const db = new DatabaseSync(dbPath)

// ── verb implementations ────────────────────────────────────────────────

function findProject(prefix) {
  return prefix
    ? db.prepare('SELECT * FROM projects WHERE prefix = ?').get(prefix.toUpperCase())
    : null
}

function digest(args) {
  const out = []
  const projects = args.project
    ? [findProject(args.project)].filter(Boolean)
    : db.prepare('SELECT * FROM projects ORDER BY prefix').all()
  if (!projects.length) {
    return args.project ? `No project with prefix ${args.project}.` : 'Eunomia is empty — no projects yet.'
  }
  for (const p of projects) {
    const tickets = db
      .prepare(
        'SELECT number, title, status, priority, doc_path, created_at, updated_at FROM tickets WHERE project_id = ? ORDER BY number'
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
         WHERE t.project_id = ? AND s.completed = 0`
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

function bulk(args) {
  const project = findProject(args.project)
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 500)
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
    const rows = db
      .prepare(
        `SELECT number, title, status, priority, doc_path, created_at, updated_at FROM tickets
         WHERE project_id = ? AND (? IS NULL OR status = ?) ORDER BY ${order} LIMIT ?`
      )
      .all(project.id, args.status ?? null, args.status ?? null, limit)
    return JSON.stringify(rows, null, 1)
  }
  if (args.table === 'subtasks') {
    if (!project) return 'Specify an existing project prefix.'
    const rows = db
      .prepare(
        `SELECT s.id, t.number AS ticket, s.title, s.completed, s.position
         FROM subtasks s JOIN tickets t ON s.ticket_id = t.id
         WHERE t.project_id = ? AND (? IS NULL OR s.completed = ?) ORDER BY s.position LIMIT ?`
      )
      .all(project.id, args.completed === undefined ? null : args.completed ? 1 : 0, args.completed === undefined ? null : args.completed ? 1 : 0, limit)
    return JSON.stringify(rows, null, 1)
  }
  if (args.table === 'receipts') {
    if (!project) return 'Specify an existing project prefix.'
    const rows = db
      .prepare(
        `SELECT r.id, r.kind, r.summary, r.created_at, t.number AS ticket
         FROM receipts r LEFT JOIN tickets t ON r.ticket_id = t.id
         WHERE r.project_id = ? AND (? IS NULL OR r.kind = ?) ORDER BY r.id DESC LIMIT ?`
      )
      .all(project.id, args.kind ?? null, args.kind ?? null, limit)
    return JSON.stringify(rows, null, 1)
  }
  return `Unknown table "${args.table}" — use tickets, subtasks, or receipts.`
}

function receipt(args) {
  const project = findProject(args.project)
  if (!project) return `No project with prefix ${args.project}.`
  if (!args.summary || !args.summary.trim()) return 'A receipt is ONE concise sentence. summary is required.'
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
    .run(project.id, ticketId, kind, args.summary.trim(), args.doc_path ?? '', new Date().toISOString())
  return `Receipt #${info.lastInsertRowid} recorded for ${project.prefix}${ticketId ? ` ticket #${args.ticket_number}` : ''}: ${args.summary.trim()}`
}

function ticketCreate(args) {
  const project = findProject(args.project)
  if (!project) return `No project with prefix ${args.project}.`
  const title = String(args.title ?? '').trim()
  if (!title) return 'Empty title — a ticket without a name is a rumour.'
  const priority = args.priority ?? 'medium'
  if (!['low', 'medium', 'high'].includes(priority)) return `Bad priority "${priority}" — use low, medium, or high.`
  const max = db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM tickets WHERE project_id = ?').get(project.id).n
  const ticketId = randomUUID()
  const now = new Date().toISOString()
  const number = Number(max) + 1
  db.prepare(
    'INSERT INTO tickets (id, project_id, number, title, status, priority, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(ticketId, project.id, number, title, 'todo', priority, String(args.description ?? '').trim(), now, now)
  for (const st of Array.isArray(args.subtasks) ? args.subtasks : []) {
    const t = String(st).trim()
    if (!t) continue
    db.prepare('INSERT INTO subtasks (id, ticket_id, title, completed, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
      .run(randomUUID(), ticketId, t, now, now)
  }
  return `Ticket ${project.prefix}-${number} created in the record.`
}

function ticketWrite(args) {
  const project = findProject(args.project)
  if (!project) return `No project with prefix ${args.project}.`
  const ticket = db
    .prepare('SELECT id FROM tickets WHERE project_id = ? AND number = ?')
    .get(project.id, args.ticket_number)
  if (!ticket) return `No ticket #${args.ticket_number} in project ${project.prefix}.`
  const now = new Date().toISOString()
  if (args.status) {
    if (!['todo', 'in_progress', 'done'].includes(args.status)) {
      return `Bad status "${args.status}" — use todo, in_progress, or done.`
    }
    db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(args.status, now, ticket.id)
  }
  if (args.subtask_title) {
    const matches = db
      .prepare('SELECT id FROM subtasks WHERE ticket_id = ? AND title = ?')
      .all(ticket.id, args.subtask_title)
    if (matches.length === 0) return `No subtask titled "${args.subtask_title}" on #${args.ticket_number}.`
    if (matches.length > 1) return `"${args.subtask_title}" matches ${matches.length} subtasks — ambiguous, refusing to guess.`
    db.prepare('UPDATE subtasks SET completed = ?, updated_at = ? WHERE id = ?')
      .run(args.subtask_completed === false ? 0 : 1, now, matches[0].id)
  }
  if (!args.status && !args.subtask_title)
    return 'eunomia_ticket is the WRITE door — it cannot READ. For state use eunomia_digest; for rows use eunomia_bulk. Never invent rows you did not receive.'
  return `Ticket #${args.ticket_number} updated.`
}

// ── tool surface ────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'eunomia_digest',
    description:
      'One call = full project state from the record: project rows, tickets with statuses, open subtask count, receipt counts and the last receipts, plus where the docs live. No doc reads. Omit project for every project.',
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
      'Filtered reads over the record: table = tickets | subtasks | receipts, optional project prefix, optional status (tickets) / completed (subtasks) / kind (receipts) filter, optional limit (default 50). Tickets carry created_at and updated_at; order by number or date with the order param.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', enum: ['tickets', 'subtasks', 'receipts'] },
        project: { type: 'string' },
        status: { type: 'string', description: 'tickets only: todo | in_progress | done' },
        completed: { type: 'boolean', description: 'subtasks only' },
        kind: { type: 'string', description: 'receipts only: event | battery | commit | decision | bug' },
        order: {
          type: 'string',
          enum: ['number_asc', 'number_desc', 'created_asc', 'created_desc'],
          description: 'tickets only: sort order (default number_asc). created_desc answers "newest first", created_asc "oldest first".'
        },
        limit: { type: 'number' }
      },
      required: ['table']
    }
  },
  {
    name: 'eunomia_ticket',
    description:
      'The ONLY door to ticket writes on the record — never touch the database with raw SQL. CREATE: pass title (plus optional priority, description, subtasks array) with NO ticket_number — the number is assigned (max+1). UPDATE (Ticket-Sync): pass ticket_number to move status (todo | in_progress | done) when work starts, or tick a subtask (exact title match) when its step is verified. Never batch ticks at close.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        ticket_number: { type: 'number', description: 'Omit when creating' },
        title: { type: 'string', description: 'Create mode: the new ticket title' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Create mode: default medium' },
        description: { type: 'string', description: 'Create mode: concise pointer text' },
        subtasks: { type: 'array', items: { type: 'string' }, description: 'Create mode: subtask titles, born unticked' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'done'] },
        subtask_title: { type: 'string', description: 'Exact subtask title to tick' },
        subtask_completed: { type: 'boolean', description: 'false = untick (default true)' }
      },
      required: ['project']
    }
  },
  {
    name: 'eunomia_receipt',
    description:
      'Write ONE concise-sentence receipt into the record — the same session it happened. kind: event | battery | commit | decision | bug. Ticket number optional.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project prefix' },
        ticket_number: { type: 'number', description: 'Optional ticket number within the project' },
        kind: { type: 'string', enum: ['event', 'battery', 'commit', 'decision', 'bug'] },
        summary: { type: 'string', description: 'ONE concise sentence' },
        doc_path: { type: 'string', description: 'Optional pointer to the full story' }
      },
      required: ['project', 'summary']
    }
  }
]

function handleToolCall(name, args) {
  try {
    if (name === 'eunomia_digest') return digest(args ?? {})
    if (name === 'eunomia_bulk') return bulk(args ?? {})
    if (name === 'eunomia_receipt') return receipt(args ?? {})
    if (name === 'eunomia_ticket') {
      const a = args ?? {}
      return typeof a.title === 'string' && a.ticket_number === undefined ? ticketCreate(a) : ticketWrite(a)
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
          serverInfo: { name: 'eunomia', version: '0.1.0' }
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