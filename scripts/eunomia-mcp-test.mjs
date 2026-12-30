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

server.kill()
process.exit(0)