#!/usr/bin/env node
/** M1 verification: spawn the Eunomia MCP server, exercise all three verbs. */
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(dirname(fileURLToPath(import.meta.url))))
const server = spawn(process.execPath, [join(root, 'tools', 'eunomia-mcp', 'server.mjs')], {
  stdio: ['pipe', 'pipe', 'inherit']
})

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
function rpc(method, params) {
  const id = ++idc
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((res) => pending.set(id, res))
}

const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
console.log('initialize:', JSON.stringify(init.result.serverInfo))
server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

const tools = await rpc('tools/list', {})
console.log('tools:', tools.result.tools.map((t) => t.name).join(', '))

const d1 = await rpc('tools/call', { name: 'eunomia_digest', arguments: {} })
console.log('digest(all):\n' + d1.result.content[0].text.slice(0, 600))

const r1 = await rpc('tools/call', {
  name: 'eunomia_receipt',
  arguments: { project: 'TEST', kind: 'event', summary: 'M1 verification receipt written by the test harness.' }
})
console.log('receipt write:', r1.result.content[0].text)

const b1 = await rpc('tools/call', { name: 'eunomia_bulk', arguments: { table: 'receipts', project: 'TEST' } })
console.log('bulk receipts:\n' + b1.result.content[0].text)

const d2 = await rpc('tools/call', { name: 'eunomia_digest', arguments: { project: 'TEST' } })
console.log('digest(TEST) receiptCount:', JSON.parse(d2.result.content[0].text)[0].receiptCount)

const bad = await rpc('tools/call', { name: 'eunomia_receipt', arguments: { project: 'NOPE', summary: 'x' } })
console.log('bad project:', bad.result.content[0].text)

// ── M2.2 ticket-write verification: seed a real TEST ticket event ──
const { DatabaseSync } = await import('node:sqlite')
const { join: pj } = await import('node:path')
const seed = new DatabaseSync(pj(root, 'databases', 'eunomia.db'))
const testProj = seed.prepare("SELECT id FROM projects WHERE prefix = 'TEST'").get()
const now = new Date().toISOString()
seed.prepare(
  'INSERT INTO tickets (id, project_id, number, title, status, priority, position, description, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
).run('seed-1', testProj.id, 900, 'M2.2 verification ticket', 'todo', 'high', 0, 'seeded for the ticket-write test', now, now)
seed.prepare('INSERT INTO subtasks (id, ticket_id, title, completed, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
  .run('seed-s1', 'seed-1', 'step one', 0, 0, now, now)
seed.prepare('INSERT INTO subtasks (id, ticket_id, title, completed, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
  .run('seed-s2', 'seed-1', 'step one', 0, 1, now, now) // deliberate duplicate for the ambiguity guard
seed.close()

const t1 = await rpc('tools/call', { name: 'eunomia_ticket', arguments: { project: 'TEST', ticket_number: 900, status: 'in_progress' } })
console.log('status move:', t1.result.content[0].text)

const t2 = await rpc('tools/call', { name: 'eunomia_ticket', arguments: { project: 'TEST', ticket_number: 900, subtask_title: 'step one', subtask_completed: true } })
console.log('ambiguity guard:', t2.result.content[0].text)

const t3 = await rpc('tools/call', { name: 'eunomia_bulk', arguments: { table: 'tickets', project: 'TEST' } })
console.log('readback:', t3.result.content[0].text)

// cleanup the seed so the TEST project stays clean for later batteries
const clean = new DatabaseSync(pj(root, 'databases', 'eunomia.db'))
clean.prepare('DELETE FROM subtasks WHERE ticket_id = ?').run('seed-1')
clean.prepare('DELETE FROM tickets WHERE id = ?').run('seed-1')
clean.close()
console.log('seed cleaned')

server.kill()
process.exit(0)