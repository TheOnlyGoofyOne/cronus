#!/usr/bin/env node
/**
 * Eunomia DB init (CRN-18 M0.1). Creates/updates databases\eunomia.db from
 * the single-source schema at src\main\services\eunomia\schema.sql, then
 * verifies: journal mode, tables, row counts. Idempotent — safe to rerun.
 *
 * Usage: node scripts/eunomia-init.mjs
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = dirname(dirname(fileURLToPath(import.meta.url))) // repo root
const schemaPath = join(root, 'src', 'main', 'services', 'eunomia', 'schema.sql')
const dbPath = join(root, 'databases', 'eunomia.db')

const schema = readFileSync(schemaPath, 'utf8')
const db = new DatabaseSync(dbPath)
db.exec(schema)

// verify
const mode = db.prepare('PRAGMA journal_mode').get()
const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((r) => r.name)
const counts = tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n])

console.log('eunomia.db at', dbPath)
console.log('journal_mode:', mode.journal_mode)
console.log('tables:', tables.join(', '))
for (const [t, n] of counts) console.log(`  ${t}: ${n} rows`)
db.close()