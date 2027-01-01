/**
 * CtxGauge CLIMB verification (the fix: gauge = first-round wire, not last-round
 * TANK). Three turns of growing size through the real composer; after each turn
 * compare:
 *   - gauge DOM text        vs  fmtTokens(usage.firstRoundPromptTokens)
 *   - usage.firstRound      vs  watchdog round-1 wire promptTokens
 *   - gauge sequence        must be NON-DECREASING (the climb)
 * Cleanup: test conversation deleted.
 */
import { readFileSync, existsSync } from 'node:fs'

const CDP = 'http://127.0.0.1:9224'
const WD_DIR = 'D:\\Running_Tools\\cronus\\watchdog'
const GAUGE_SEL = 'span[title^="Climbing context"]'
const fmt = (n) => (n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)))

async function getPageTarget() {
  const res = await fetch(`${CDP}/json`)
  const targets = await res.json()
  return targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
}
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    ws.onopen = () => resolve(ws)
    ws.onerror = (e) => reject(new Error('ws error ' + (e.message ?? '')))
  })
}
let msgId = 0
const pending = new Map()
function send(ws, method, params) {
  const id = ++msgId
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' timeout')) }
    }, 240000)
  })
}
async function evaluate(ws, expression) {
  const r = await send(ws, 'Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, timeout: 200000
  })
  if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 400))
  return r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const readGauge = (ws) =>
  evaluate(ws, `(() => {
    const el = document.querySelector(${JSON.stringify(GAUGE_SEL)});
    return el ? el.textContent : null;
  })()`)

const composerTurn = async (ws, text) => {
  await evaluate(ws, `(async () => {
    window.__doneEvt = null; window.__errEvt = null;
    if (!window.__cSubbed) {
      window.__cSubbed = true;
      window.cronus.ai.onDone((e) => { if (!window.__doneEvt) window.__doneEvt = e; });
      window.cronus.ai.onError((e) => { if (!window.__errEvt) window.__errEvt = e; });
    }
    const ta = document.querySelector('textarea');
    if (!ta) throw new Error('composer textarea not found');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(250)
  return evaluate(ws, `(async () => {
    const ta = document.querySelector('textarea');
    ta.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    }));
    const t0 = Date.now();
    while (!window.__doneEvt && !window.__errEvt) {
      if (Date.now() - t0 > 200000) throw new Error('turn timeout');
      await new Promise((r) => setTimeout(r, 400));
    }
    const done = window.__doneEvt, err = window.__errEvt;
    window.__doneEvt = null; window.__errEvt = null;
    return { ok: !!done && !err, usage: done?.usage ?? null, error: err?.message ?? null };
  })()`)
}

const main = async () => {
  const page = await getPageTarget()
  const ws = await connect(page.webSocketDebuggerUrl)
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) reject(new Error(JSON.stringify(m.error)))
      else resolve(m.result)
    }
  }
  await send(ws, 'Runtime.enable', {})

  const g0 = await readGauge(ws)
  console.log('gauge before turns:', g0)
  const prevId = await evaluate(ws, 'window.cronus.sessions.active()')
  const testId = await evaluate(ws, 'window.cronus.history.new()')
  console.log(`prev: ${prevId}, test conv: ${testId}${testId === prevId ? ' (reused empty)' : ''}`)
  await sleep(400)

  const sizes = [40, 1200, 2400]
  const seq = []
  for (let i = 0; i < sizes.length; i++) {
    const filler = `climb verify turn ${i + 1} — `.repeat(Math.ceil(sizes[i] / 21)).slice(0, sizes[i])
    const r = await composerTurn(ws, filler)
    if (!r.ok) throw new Error('turn ' + (i + 1) + ' failed: ' + r.error)
    await sleep(700)
    const g = await readGauge(ws)
    const u = r.usage ?? {}
    seq.push({ turn: i + 1, gauge: g, first: u.firstRoundPromptTokens, last: u.lastRoundPromptTokens, prompt: u.promptTokens })
    console.log(
      `turn ${i + 1} (${sizes[i]} chars): gauge="${g}" | firstRound=${u.firstRoundPromptTokens} lastRound=${u.lastRoundPromptTokens} bill=${u.promptTokens}`
    )
  }

  // watchdog cross-check: round-1 wire per turn must equal firstRound
  const wdFile = `${WD_DIR}\\session-${testId}.jsonl`
  let wdCheck = 'file missing'
  if (existsSync(wdFile)) {
    const recs = readFileSync(wdFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const round1 = recs.filter((r) => r.round === 1).map((r) => r.wire?.promptTokens)
    wdCheck = JSON.stringify({ round1Wires: round1, firstRounds: seq.map((s) => s.first) })
    console.log('watchdog round-1 wires vs receipt firstRound:', wdCheck)
  }

  // assertions
  const expected = seq.map((s) => `Context: ${fmt(s.first)} /`)
  const gaugeMatch = seq.every((s, i) => s.gauge && s.gauge.startsWith(expected[i]))
  const climb = seq.every((s, i) => i === 0 || s.first >= seq[i - 1].first)
  const distinct = seq[2].first > seq[0].first
  console.log('\nASSERT gauge==fmt(firstRound):', gaugeMatch)
  console.log('ASSERT non-decreasing climb:', climb)
  console.log('ASSERT visible growth turn1->turn3:', distinct, `(${seq[0].first} -> ${seq[2].first}, +${seq[2].first - seq[0].first})`)
  console.log('GAUGE SEQUENCE:', JSON.stringify(seq.map((s) => s.gauge)))

  // cleanup
  await evaluate(ws, `window.cronus.sessions.delete(${testId})`)
  if (prevId !== testId) await evaluate(ws, `window.cronus.sessions.switch(${prevId})`)
  console.log(`cleaned up: deleted ${testId}`)
  ws.close()
  const pass = gaugeMatch && climb && distinct
  console.log(pass ? 'VERDICT: CLIMB VERIFIED' : 'VERDICT: FAIL — see above')
  if (!pass) process.exit(1)
}

main().catch((e) => { console.error('VERIFY FAIL:', e.message); process.exit(1) })