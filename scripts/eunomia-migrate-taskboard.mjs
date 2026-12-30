#!/usr/bin/env node
/**
 * Eunomia M3 — migrate Taskboard history for CRN + SHOW (Oscar) only
 * (Alan's ruling: the rest waits for a review after Eunomia is operational).
 *
 * Fidelity rules:
 * - Taskboard ids are PRESERVED as Eunomia ids (traceable both ways) and
 *   also stored in external_id.
 * - Status mapping: archived -> done (Eunomia's three-state rule);
 *   todo / in_progress / done map 1:1.
 * - Idempotent: each run REPLACES the two projects' rows in one transaction,
 *   so reruns never duplicate.
 * - Verification is built in: row counts and per-status counts are compared
 *   against Taskboard at the end; any mismatch exits 1.
 *
 * Usage: node scripts/eunomia-migrate-taskboard.mjs
 */
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = join(dirname(dirname(fileURLToPath(import.meta.url))))
const TASKBOARD = 'D:\\Running_Tools\\taskboard\\taskboard.db'
const EUNOMIA = join(root, 'databases', 'eunomia.db')
const PREFIXES = ['CRN', 'SHOW']
// migrated projects keep their EXISTING doc homes — no doc moves (history
// lives where history lives). Digest shows absolute folders as-is.
const FOLDERS = {
  CRN: 'D:\\SashasFolder\\board-docs\\CRN',
  SHOW: 'D:\\Running_Tools\\oscar-trash-talk'
}

const src = new DatabaseSync(TASKBOARD)
const dst = new DatabaseSync(EUNOMIA)

const mapStatus = (s) => (s === 'archived' ? 'done' : s)

const report = []
let mismatches = 0

for (const prefix of PREFIXES) {
  const sp = src.prepare('SELECT * FROM projects WHERE prefix = ?').get(prefix)
  if (!sp) {
    console.error(`Taskboard has no project ${prefix} — aborting.`)
    process.exit(1)
  }
  const tickets = src
    .prepare('SELECT * FROM tickets WHERE project_id = ? ORDER BY number')
    .all(sp.id)
  const subtaskIds = new Set()
  const subtasks = []
  for (const t of tickets) {
    for (const s of src.prepare('SELECT * FROM subtasks WHERE ticket_id = ? ORDER BY position').all(t.id)) {
      subtasks.push({ ...s, ticket_id: t.id })
      subtaskIds.add(s.id)
    }
  }

  // replace-in-transaction: idempotent by construction. FK enforcement is
  // per-connection and ON by default in node:sqlite — the replace deletes
  // tickets that live receipts point at, so this connection drops the FK
  // for the duration (the app's own connection keeps it ON, untouched).
  dst.exec('PRAGMA foreign_keys = OFF')
  dst.exec('BEGIN')
  try {
    // RESYNC-SAFE: ticket and project ids are PRESERVED from Taskboard, so a
    // rerun re-inserts the same ids and receipts stay attached — we never
    // delete receipts here (an in-session receipt must survive a resync).
    const existing = dst.prepare('SELECT id FROM projects WHERE prefix = ?').get(prefix)
    if (existing) {
      dst.prepare('DELETE FROM subtasks WHERE ticket_id IN (SELECT id FROM tickets WHERE project_id = ?)').run(existing.id)
      dst.prepare('DELETE FROM tickets WHERE project_id = ?').run(existing.id)
      dst.prepare('DELETE FROM projects WHERE id = ?').run(existing.id)
    }
    dst.prepare(
      'INSERT INTO projects (id, prefix, name, folder, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(sp.id, sp.prefix, sp.name, FOLDERS[prefix], sp.status, sp.created_at, sp.updated_at)

    const insTicket = dst.prepare(
      `INSERT INTO tickets (id, project_id, number, title, status, priority, position, description, doc_path, external_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const t of tickets) {
      insTicket.run(t.id, sp.id, t.number, t.title, mapStatus(t.status), t.priority, t.position, t.description ?? '', '', t.id, t.created_at, t.updated_at)
    }
    const insSub = dst.prepare(
      'INSERT INTO subtasks (id, ticket_id, title, completed, position, external_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    for (const s of subtasks) {
      insSub.run(s.id, s.ticket_id, s.title, s.completed ? 1 : 0, s.position, s.id, new Date().toISOString(), new Date().toISOString())
    }
    dst.exec('COMMIT')
  } catch (err) {
    dst.exec('ROLLBACK')
    dst.exec('PRAGMA foreign_keys = ON')
    throw err
  }
  dst.exec('PRAGMA foreign_keys = ON')

  // verification: counts + per-status agreement against the source
  const dstTickets = dst.prepare('SELECT status, COUNT(*) AS n FROM tickets WHERE project_id = ? GROUP BY status').all(sp.id)
  // map status BEFORE aggregating — grouping the raw source first would split
  // archived+done into two rows and compare false (caught first run)
  const srcAgg = new Map()
  for (const r of src
    .prepare('SELECT status, COUNT(*) AS n FROM tickets WHERE project_id = ? GROUP BY status')
    .all(sp.id)) {
    const s = mapStatus(r.status)
    srcAgg.set(s, (srcAgg.get(s) ?? 0) + r.n)
  }
  const srcTickets = [...srcAgg.entries()].map(([status, n]) => ({ status, n }))
  const dstCount = dst.prepare('SELECT COUNT(*) AS n FROM tickets WHERE project_id = ?').get(sp.id).n
  const dstSubs = dst
    .prepare('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id IN (SELECT id FROM tickets WHERE project_id = ?)')
    .get(sp.id).n

  const statusMatch = JSON.stringify(dstTickets.sort((a, b) => a.status.localeCompare(b.status))) ===
    JSON.stringify(srcTickets.sort((a, b) => a.status.localeCompare(b.status)))
  const ok = dstCount === tickets.length && dstSubs === subtasks.length && statusMatch
  if (!ok) mismatches++
  report.push({
    prefix,
    tickets: `${dstCount}/${tickets.length}`,
    subtasks: `${dstSubs}/${subtasks.length}`,
    statuses: statusMatch ? 'match (archived->done mapped)' : 'MISMATCH: ' + JSON.stringify({ dst: dstTickets, src: srcTickets })
  })
}

src.close()
dst.close()

console.log('Migration report (Eunomia / Taskboard):')
for (const r of report) {
  console.log(`  ${r.prefix}: tickets ${r.tickets}, subtasks ${r.subtasks}, statuses ${r.statuses}`)
}
if (mismatches) {
  console.error('MIGRATION FAILED — counts do not match.')
  process.exit(1)
}
console.log('Migration verified: row counts and statuses match Taskboard.')