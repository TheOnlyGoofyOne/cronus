#!/usr/bin/env node
/**
 * CRN-35 — Context Watchdog reader.
 *
 * Reads watchdog\session-*.jsonl (one JSON record per model round, written
 * by src/main/services/watchdog.ts) and prints a per-session report:
 *
 *   - per turn: round count, composition split, wire size, reconciliation
 *     delta, cumulative-vs-last-round amplification (the resend tax)
 *   - per session: fixed payload, history growth curve across turns,
 *     recon stats, dead turns, sub-agent rounds
 *
 * Usage:
 *   node tools/context-watchdog-report.mjs            # all sessions
 *   node tools/context-watchdog-report.mjs 42         # one session id
 *   node tools/context-watchdog-report.mjs --raw      # every record, one line each
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const WD_DIR = join(here, '..', 'watchdog')

const args = process.argv.slice(2)
const rawMode = args.includes('--raw')
const onlySession = args.find((a) => /^\d+$/.test(a))

function loadSessions() {
  let files
  try {
    files = readdirSync(WD_DIR).filter((f) => f.startsWith('session-') && f.endsWith('.jsonl'))
  } catch {
    console.error(`no watchdog dir at ${WD_DIR} — has the app run a turn yet?`)
    process.exit(1)
  }
  const sessions = []
  for (const f of files) {
    const id = f.replace(/^session-/, '').replace(/\.jsonl$/, '')
    if (onlySession && id !== onlySession) continue
    const lines = readFileSync(join(WD_DIR, f), 'utf8').split('\n').filter(Boolean)
    const records = []
    let bad = 0
    for (const line of lines) {
      try {
        records.push(JSON.parse(line))
      } catch {
        bad++
      }
    }
    sessions.push({ id, file: f, records, bad })
  }
  return sessions
}

const fmt = (n) => (n === null || n === undefined ? '—' : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n))

const turnLabel = (ts) => (ts ?? '').slice(5, 16).replace('T', ' ')

function reportSession(s) {
  console.log(`\n${'='.repeat(72)}`)
  console.log(`SESSION ${s.id}  (${s.records.length} records${s.bad ? `, ${s.bad} bad lines` : ''})`)
  console.log('='.repeat(72))

  const rounds = s.records.filter((r) => r.event === 'round' && !r.agent)
  const dead = s.records.filter((r) => r.event === 'dead-turn')
  const subagent = s.records.filter((r) => r.agent)

  // group main rounds by requestId (turn)
  const turns = new Map()
  for (const r of rounds) {
    if (!turns.has(r.requestId)) turns.set(r.requestId, [])
    turns.get(r.requestId).push(r)
  }

  console.log(`\nPER TURN (${turns.size} turns)`)
  console.log(
    'start           turns  sys     tools   hist   exhaust  wire(final)  reconΔ   cum/wire'
  )
  for (const [rid, rs] of turns) {
    const first = rs[0]
    const last = rs[rs.length - 1]
    const c = last.composition
    const wire = last.wire?.promptTokens ?? null
    const cum = last.cumulativePromptTokens ?? null
    const amp = wire && cum ? `${(cum / wire).toFixed(1)}x` : '—'
    console.log(
      `${turnLabel(first.ts)}  ${String(rs.length).padStart(4)}  ${fmt(c?.system).padStart(6)}  ` +
        `${fmt(c?.tools).padStart(6)}  ${fmt(c?.history.tokens).padStart(6)}  ${fmt(c?.toolResults.tokens).padStart(8)}  ` +
        `${fmt(wire).padStart(10)}  ${fmt(last.recon).padStart(7)}  ${amp.padStart(7)}  ${rid.slice(0, 8)}`
    )
  }

  // growth curve: history tokens on the FINAL round of each turn, in order
  const curve = [...turns.values()].map((rs) => {
    const last = rs[rs.length - 1]
    return { ts: last.ts, hist: last.composition?.history.tokens ?? 0, wire: last.wire?.promptTokens ?? 0 }
  })
  if (curve.length > 1) {
    console.log('\nGROWTH (final-round history tokens per turn)')
    let prev = null
    for (const pt of curve) {
      const d = prev === null ? '' : ` (${pt.hist - prev >= 0 ? '+' : ''}${pt.hist - prev})`
      console.log(`  ${turnLabel(pt.ts)}  hist ${fmt(pt.hist)}${d}  wire ${fmt(pt.wire)}`)
      prev = pt.hist
    }
  }

  // recon stats
  const recons = rounds.map((r) => r.recon).filter((n) => typeof n === 'number')
  if (recons.length) {
    const mean = Math.round(recons.reduce((a, b) => a + b, 0) / recons.length)
    const max = recons.reduce((a, b) => Math.abs(a) > Math.abs(b) ? a : b)
    const min = recons.reduce((a, b) => a < b ? a : b)
    console.log(`\nRECONCILIATION: mean Δ ${mean}, range [${min}, ${max}] over ${recons.length} rounds`)
    console.log('  wire >> composition = something unaccounted rides; wire << composition = something dropped')
  }

  // images (vision-overload predictor)
  const imgRounds = rounds.filter((r) => (r.composition?.images?.count ?? 0) > 0)
  if (imgRounds.length) {
    const bytes = imgRounds.reduce((a, r) => a + (r.composition.images.bytes || 0), 0)
    console.log(`\nIMAGES: ${imgRounds.length} rounds carried image payloads, ${fmt(bytes)}B total`)
  }

  if (subagent.length) {
    console.log(`\nSUB-AGENT ROUNDS: ${subagent.length} (${[...new Set(subagent.map((r) => r.agent))].join(', ')})`)
  }
  if (dead.length) {
    console.log(`\nDEAD TURNS: ${dead.length} — turn ended with no usage and no text:`)
    for (const d of dead) console.log(`  ${turnLabel(d.ts)}  req ${d.requestId.slice(0, 8)}  round ${d.round}`)
  }
}

const sessions = loadSessions()
if (rawMode) {
  for (const s of sessions) for (const r of s.records) console.log(JSON.stringify(r))
} else if (!sessions.length) {
  console.log(onlySession ? `no records for session ${onlySession}` : 'no session files found')
} else {
  for (const s of sessions) reportSession(s)
}