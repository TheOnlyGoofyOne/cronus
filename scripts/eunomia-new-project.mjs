#!/usr/bin/env node
/**
 * Eunomia project birth (CRN-18 M0.2). Creates the project row in
 * eunomia.db AND copies the six-doc template set into eunomia\<PREFIX>\
 * with an empty cards\ folder — every project looks identical at birth.
 *
 * Usage: node scripts/eunomia-new-project.mjs <PREFIX> <Project Name>
 * Idempotent guard: refuses if the prefix or the folder already exists.
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const dbPath = join(root, 'databases', 'eunomia.db')
const eunomiaRoot = join(root, 'eunomia')
const templatesDir = join(eunomiaRoot, 'templates')

const [prefix, name] = process.argv.slice(2)
if (!prefix || !name) {
  console.error('Usage: node scripts/eunomia-new-project.mjs <PREFIX> <Project Name>')
  process.exit(1)
}
const PREFIX = prefix.toUpperCase()
if (!/^[A-Z][A-Z0-9]*$/.test(PREFIX)) {
  console.error('PREFIX must be letters/digits, starting with a letter (CRN, SHOW, TEST...)')
  process.exit(1)
}

const db = new DatabaseSync(dbPath)
const existing = db.prepare('SELECT id FROM projects WHERE prefix = ?').get(PREFIX)
if (existing) {
  console.error(`Project ${PREFIX} already exists (id ${existing.id}) — refusing.`)
  process.exit(1)
}

const projectFolder = join(eunomiaRoot, PREFIX)
if (existsSync(projectFolder)) {
  console.error(`Folder eunomia\\${PREFIX} already exists but has no project row — resolve by hand.`)
  process.exit(1)
}

// ULID-ish id: 48-bit time + 80 random bits, Crockford base32 — sorts by birth
const CROCK = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
function ulid() {
  let t = Date.now()
  let time = ''
  for (let i = 0; i < 10; i++) {
    time = CROCK[t % 32] + time
    t = Math.floor(t / 32)
  }
  const rand = randomBytes(16)
  let rnd = ''
  for (const b of rand) rnd += CROCK[b % 32]
  return time + rnd
}

const now = new Date().toISOString()
const id = ulid()
db.prepare(
  'INSERT INTO projects (id, prefix, name, folder, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
).run(id, PREFIX, name, PREFIX, 'active', now, now)

// copy the template set, minus the README (that is the template folder's own)
mkdirSync(join(projectFolder, 'cards'), { recursive: true })
for (const doc of ['research.md', 'blueprint.md', 'worklog.md', 'bugs.md', 'testing.md', 'notes.md']) {
  cpSync(join(templatesDir, doc), join(projectFolder, doc))
}

console.log(`Project born: ${PREFIX} — ${name}`)
console.log(`  row id: ${id}`)
console.log(`  folder: eunomia\\${PREFIX}\\ (six docs + cards\\)`)
db.close()