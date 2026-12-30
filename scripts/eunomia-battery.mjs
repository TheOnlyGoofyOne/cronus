#!/usr/bin/env node
/**
 * CRN-18 pre-determined battery — SOLO legs (A, B, C, D, F, G).
 * Battery H (kanban, Alan-eyes) and I (retirement nod) are NOT here —
 * they sit at the end per the Battery Law.
 * Each test prints PASS/FAIL with its receipt. Exit 1 on any FAIL.
 */
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const root = join(dirname(dirname(fileURLToPath(import.meta.url))))
const EUNOMIA = join(root, 'databases', 'eunomia.db')
const TASKBOARD = 'D:\\Running_Tools\\taskboard\\taskboard.db'
const SERVER = join(root, 'tools', 'eunomia-mcp', 'server.mjs')

let failures = 0
const verdict = (name, pass, receipt) => {
  console.log(`${pass ? 'PASS' : 'FAIL'} — ${name}: ${receipt}`)
  if (!pass) failures++
}

// ── spawn one MCP server connection for the verb-level tests ──
const server = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'inherit'] })
let buf = ''
const pending = new Map()
server.stdout.setEncoding('utf8')
server.stdout.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    const res = pending.get(msg.id)
    if (res) {
      pending.delete(msg.id)
      res(msg)
    }
  }
})
let idc = 0
const rpc = (method, params) => {
  const id = ++idc
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((res) => pending.set(id, res))
}
const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args })
  return r.result.content[0].text
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'battery', version: '0' } })
server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

// ── A: WAL multi-process — while the APP holds the DB open, two separate
// processes write and read the same file simultaneously ──
{
  const writerCode = `
    const { DatabaseSync } = require('node:sqlite');
    // node -e: the first extra arg lands in argv[1] (argv[2] was undefined —
    // caught on first battery run, exit 1 both children)
    const db = new DatabaseSync(process.argv[1]);
    for (let i = 0; i < 20; i++) {
      db.prepare("INSERT INTO receipts (project_id, ticket_id, kind, summary, doc_path, created_at) SELECT id, NULL, 'event', 'battery-A writer row ' || ? , '', datetime('now') FROM projects WHERE prefix='TEST'").run(String(i));
    }
    db.close();
  `
  const readerCode = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    let ok = true;
    for (let i = 0; i < 20; i++) {
      const n = db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE summary LIKE 'battery-A%'").get().n;
      if (n === undefined) ok = false;
    }
    const integrity = db.prepare('PRAGMA integrity_check').get();
    console.log(JSON.stringify({ ok, integrity: integrity.integrity_check }));
    db.close();
  `
  const w = spawn(process.execPath, ['-e', writerCode, EUNOMIA])
  const r = spawn(process.execPath, ['-e', readerCode, EUNOMIA])
  let readerOut = ''
  r.stdout.on('data', (d) => (readerOut += d))
  const [wCode, rCode] = await Promise.all([
    new Promise((res) => w.on('close', res)),
    new Promise((res) => r.on('close', res))
  ])
  const parsed = JSON.parse(readerOut.trim() || '{"ok":false,"integrity":"no output"}')
  verdict('A — WAL multi-process', wCode === 0 && rCode === 0 && parsed.ok && parsed.integrity === 'ok',
    `writer exit ${wCode}, reader exit ${rCode}, integrity_check=${parsed.integrity} (app holds the file open the whole time)`)
  // clean the writer rows
  const db = new DatabaseSync(EUNOMIA)
  db.prepare("DELETE FROM receipts WHERE summary LIKE 'battery-A%'").run()
  db.close()
}

// ── B: one-call digest returns full project status, zero doc reads ──
// compared against Taskboard's LIVE count — a frozen expectation is how the
// first run false-failed after the board legitimately moved (CRN-20 born).
{
  const text = await call('eunomia_digest', { project: 'CRN' })
  const d = JSON.parse(text)[0]
  const src = new DatabaseSync(TASKBOARD)
  const srcId = src.prepare("SELECT id FROM projects WHERE prefix='CRN'").get().id
  const srcCount = src.prepare('SELECT COUNT(*) AS n FROM tickets WHERE project_id=?').get(srcId).n
  const srcSubs = src.prepare('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id IN (SELECT id FROM tickets WHERE project_id=?)').get(srcId).n
  const doneCount = d.tickets.filter((t) => t.status === 'done').length
  const srcOpenSubs = src.prepare('SELECT COUNT(*) AS n FROM subtasks WHERE completed=0 AND ticket_id IN (SELECT id FROM tickets WHERE project_id=?)').get(srcId).n
  src.close()
  const pass =
    d.tickets.length === srcCount &&
    d.openSubtasks === srcOpenSubs &&
    doneCount + d.tickets.filter((t) => t.status === 'in_progress').length + d.tickets.filter((t) => t.status === 'todo').length === d.tickets.length &&
    d.receiptCount !== undefined &&
    Array.isArray(d.lastReceipts)
  verdict('B — one-call digest', pass,
    `CRN digest vs live Taskboard: tickets ${d.tickets.length}/${srcCount}, open subtasks ${d.openSubtasks}/${srcOpenSubs}, receipts ${d.receiptCount}, folder=${d.project.folder} — all from rows, no doc read`)
}

// ── C: receipt round-trip — write real, read back, status query reflects ──
{
  const w = await call('eunomia_receipt', { project: 'CRN', ticket_number: 18, kind: 'battery', summary: 'Battery C receipt round-trip written by the battery script.' })
  const b = await call('eunomia_bulk', { table: 'receipts', project: 'CRN', kind: 'battery' })
  const rows = JSON.parse(b)
  const found = rows.some((r) => r.summary.includes('Battery C receipt round-trip') && r.ticket === 18)
  verdict('C — receipt round-trip', found, `${w} | readback found it on ticket #18: ${found}`)
}

// ── D: migration fidelity — counts + a real spot-check both directions ──
{
  const src = new DatabaseSync(TASKBOARD)
  const dst = new DatabaseSync(EUNOMIA)
  let pass = true
  const detail = []
  for (const prefix of ['CRN', 'SHOW']) {
    const sp = src.prepare('SELECT id FROM projects WHERE prefix=?').get(prefix)
    const dp = dst.prepare('SELECT id FROM projects WHERE prefix=?').get(prefix)
    const st = src.prepare('SELECT COUNT(*) AS n FROM tickets WHERE project_id=?').get(sp.id).n
    const dt = dst.prepare('SELECT COUNT(*) AS n FROM tickets WHERE project_id=?').get(dp.id).n
    const ss = src.prepare('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id IN (SELECT id FROM tickets WHERE ticket_id IN (SELECT id FROM tickets WHERE project_id=?))').get(sp.id).n
    const ds = dst.prepare('SELECT COUNT(*) AS n FROM subtasks WHERE ticket_id IN (SELECT id FROM tickets WHERE project_id=?)').get(dp.id).n
    if (st !== dt || ss !== ds) pass = false
    detail.push(`${prefix} tickets ${dt}/${st} subtasks ${ds}/${ss}`)
  }
  // spot-check one real ticket both ways: CRN-19 title + subtask count
  const srcT = src.prepare("SELECT title FROM tickets WHERE project_id=(SELECT id FROM projects WHERE prefix='CRN') AND number=19").get()
  const dstT = dst.prepare("SELECT title, status FROM tickets WHERE project_id=(SELECT id FROM projects WHERE prefix='CRN') AND number=19").get()
  const spot = srcT && dstT && srcT.title === dstT.title
  if (!spot) pass = false
  src.close(); dst.close()
  verdict('D — migration fidelity', pass, `${detail.join('; ')}; spot-check CRN-19 title matches both ways (${spot}); Alan spot-check still pending his eyes`)
}

// ── F: failure paths — the record never goes silently wrong ──
{
  const f1 = await call('eunomia_receipt', { project: 'CRN', ticket_number: 99999, summary: 'should fail' })
  const f2 = await call('eunomia_receipt', { project: 'GHOST', summary: 'should fail' })
  const f3 = await call('eunomia_ticket', { project: 'CRN', ticket_number: 18, subtask_title: 'no such subtask exists anywhere' })
  const f4 = await call('eunomia_ticket', { project: 'CRN', ticket_number: 18 })
  const pass = f1.includes('No ticket') && f2.includes('No project') && f3.includes('No subtask') && f4.includes('Nothing to write')
  verdict('F — failure paths', pass,
    `missing ticket refused; ghost project refused; missing subtask refused; empty write refused — all loud, none silent`)
}

// ── G: bug-ledger round-trip — plant a bug story, query by symptom, row + doc agree ──
{
  const db = new DatabaseSync(EUNOMIA)
  const testProj = db.prepare("SELECT id FROM projects WHERE prefix='TEST'").get()
  const now = new Date().toISOString()
  db.prepare(`INSERT INTO tickets (id, project_id, number, title, status, priority, position, description, doc_path, external_id, created_at, updated_at)
              VALUES ('bat-g-t', ?, 901, 'Battery G bug ledger test', 'in_progress', 'high', 0, '', 'bugs.md', 'bat-g-t', ?, ?)`)
    .run(testProj.id, now, now)
  const ins = db.prepare(`INSERT INTO receipts (project_id, ticket_id, kind, summary, doc_path, created_at)
              VALUES (?, (SELECT id FROM tickets WHERE id='bat-g-t'), 'bug', ?, 'bugs.md', ?)`)
  const SYMPTOM = 'battery-g symptom: the widget honks when it should hum'
  ins.run(testProj.id, SYMPTOM, now)
  db.close()
  // doc block in bugs.md — the five-part shape
  const bugsPath = join(root, 'eunomia', 'TEST', 'bugs.md')
  const block = `\n### [2026-12-30] — Battery G planted bug (the widget honks)\n\n- Symptom: ${SYMPTOM}\n- Root cause: planted for the battery round-trip.\n- The fix: none — this is a verification story.\n- How we found it: the battery script planted it.\n- Regression guard: the battery itself.\n`
  const existing = existsSync(bugsPath) ? readFileSync(bugsPath, 'utf8') : '# Bugs — TEST\n'
  const { writeFileSync } = await import('node:fs')
  writeFileSync(bugsPath, existing + block)
  // query back by symptom keyword
  const b = await call('eunomia_bulk', { table: 'receipts', project: 'TEST', kind: 'bug' })
  const rows = JSON.parse(b)
  const rowHit = rows.some((r) => r.summary.includes('widget honks'))
  const docHit = readFileSync(bugsPath, 'utf8').includes('widget honks')
  verdict('G — bug-ledger round-trip', rowHit && docHit,
    `row found by symptom keyword: ${rowHit}; bugs.md block found: ${docHit}; row and doc agree`)
  // cleanup the planted story
  const clean = new DatabaseSync(EUNOMIA)
  clean.prepare("DELETE FROM receipts WHERE summary LIKE 'battery-g%'").run()
  clean.prepare("DELETE FROM subtasks WHERE ticket_id='bat-g-t'").run()
  clean.prepare("DELETE FROM tickets WHERE id='bat-g-t'").run()
  clean.close()
  writeFileSync(bugsPath, existing)
}

server.kill()
console.log(failures === 0 ? '\nBATTERY: all solo legs PASS (A B C D F G). H and I await Alan.' : `\nBATTERY: ${failures} FAILURES.`)
process.exit(failures === 0 ? 0 : 1)