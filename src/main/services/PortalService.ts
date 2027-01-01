import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import { appendFileSync, statSync, renameSync, createReadStream, mkdirSync } from 'fs'
import { extname, join } from 'path'
import { app } from 'electron'
import type { AddressInfo } from 'net'
import { WebSocketServer, type WebSocket } from 'ws'
import { IPC, type ApprovalDecision } from '@shared/ipc'
import type { ChatRequest, PortalStatus } from '@shared/types'
import type { SettingsService } from './SettingsService'
import type { AIService } from './ai/AIService'
import type { MemoryService } from './MemoryService'
import type { ToolRegistry } from './tools/ToolRegistry'
import type { WeatherService } from './WeatherService'
import type { SystemStatsService } from './SystemStatsService'
import type { SttService } from './voice/SttService'
import type { TtsService } from './voice/TtsService'
import { PHONE_HTML } from './portal/phoneHtml'
import { PORTAL_ASSETS } from './portal/portalAssets'
import { cronusRoot } from './dataPaths'

/**
 * CRN-5 — the Phone Portal: a token-gated HTTP + WebSocket door into Cronus
 * so the main chat is reachable from a phone over Tailscale.
 *
 * Architecture (additive — the desktop app never routes through this):
 *  - ONE HTTP server serves the self-contained phone page (phoneHtml.ts) and
 *    upgrades /ws to a WebSocket. No static file tree, no bundler coupling.
 *  - The WS carries a tiny JSON protocol: auth → req/res → ev broadcast.
 *  - Every request is a WHITELISTED route that calls the SAME service
 *    methods the IPC layer calls (ipc.ts is the reference map) — no logic
 *    is reimplemented here.
 *  - Live events reach the phone through AIService's mirror hook: desktop
 *    webContents.send keeps firing exactly as before, and every AI event is
 *    ALSO broadcast to authenticated portal sockets.
 *
 * Security posture (v1, LAN/Tailscale-only by design):
 *  - Bind defaults to loopback; the user opts in to a reachable bind in
 *    Settings → Portal. The token is required on every socket before any
 *    route answers, and compared in constant time.
 *  - settings.public strips every secret (API keys, voice keys, GitHub
 *    token) — the phone only ever sees the brain label and name.
 *  - The route table is closed: unknown methods get an error, period.
 */

// NUKE (2026-12-28): PROVIDER_IDS died with the legacy stack — the brain is
// whatever the Model Library says is active, resolved inside AIService.
// CRN-34 (2026-12-31): MODE_IDS died too — no types of chats; every turn is
// full agent. An old phone tab may still send req.mode — ignored gracefully.

/** CRN-38: portal card-media MIME map — images added on top of the
 *  CardMediaServer (CRN-31) video/audio set; unknown ext = octet-stream
 *  (the portal's file-card renders it as a download link).
 *  CRN-38 html ruling (Alan, 2027-01-01): html/htm serve as text/html INLINE
 *  so the phone card is a link that OPENS the page in a new tab — no iframe. */
const PORTAL_MEDIA_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4'
}

/** AI channels mirrored from AIService to authenticated portal sockets. */
const MIRRORED_CHANNELS = new Set<string>([
  IPC.AI_TOKEN,
  IPC.AI_DONE,
  IPC.AI_ERROR,
  IPC.TOOL_EVENT,
  IPC.AGENT_EVENT,
  IPC.TOOL_APPROVAL_REQUEST,
  IPC.NOTIFY
])

interface PortalDeps {
  settings: SettingsService
  ai: AIService
  memory: MemoryService
  tools: ToolRegistry
  weather: WeatherService
  stats: SystemStatsService
  stt: SttService
  tts: TtsService
  /** CRN-24: the phone door deletes chats too — the cache law follows it */
  cache?: import('./CacheService').CacheService
}

interface PendingSocket {
  ws: WebSocket
  authenticated: boolean
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

export class PortalService {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private sockets = new Set<PendingSocket>()
  private detachMirror: (() => void) | null = null
  /** the config the RUNNING server was started with — sync() diffs against it */
  private runningWith: { bind: string; port: number } | null = null
  private port = 0

  constructor(private readonly deps: PortalDeps) {}

  /** true when the settings say "on" and a token exists */
  private want(): { enabled: boolean; bind: string; port: number; token: string } {
    const s = this.deps.settings.get()
    const p = s.portal ?? { enabled: false, bind: '127.0.0.1', port: 8877, token: '' }
    return { enabled: !!p.enabled, bind: p.bind || '127.0.0.1', port: p.port || 8877, token: p.token || '' }
  }

  /**
   * Reconcile the running server with the settings. Called at startup, after
   * every settings SET, and after token rotation. Idempotent.
   */
  sync(): void {
    const want = this.want()

    // first enable without a token → mint one and persist it
    if (want.enabled && !want.token) {
      const token = randomBytes(18).toString('base64url')
      this.deps.settings.set({ portal: { ...want, token } })
      want.token = token
    }

    const shouldRun = want.enabled && !!want.token
    if (shouldRun && !this.server) {
      void this.start(want)
      return
    }
    if (!shouldRun && this.server) {
      this.stop()
      return
    }
    if (shouldRun && this.runningWith && (this.runningWith.bind !== want.bind || this.runningWith.port !== want.port)) {
      this.stop()
      void this.start(want)
    }
    // token rotation needs no restart — sockets re-auth on next message, and
    // new handshakes compare against settings live.
  }

  private async start(want: { bind: string; port: number; token: string }): Promise<void> {
    const srv = createServer((req, res) => void this.handleHttp(req, res))
    const wss = new WebSocketServer({ noServer: true })

    srv.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== '/ws') {
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req)
      })
    })

    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject)
        srv.listen(want.port, want.bind, () => {
          srv.removeListener('error', reject)
          resolve()
        })
      })
    } catch (err) {
      console.error('[portal] failed to start:', err)
      this.server = null
      return
    }

    const addr = srv.address() as AddressInfo
    this.port = addr.port
    this.server = srv
    this.wss = wss
    this.runningWith = { bind: want.bind, port: want.port }

    wss.on('connection', (ws: WebSocket) => {
      const entry: PendingSocket = { ws, authenticated: false }
      this.sockets.add(entry)
      // reject unauthenticated sockets that go quiet immediately
      const authTimer = setTimeout(() => {
        if (!entry.authenticated) ws.close(4001, 'auth timeout')
      }, 8000)
      ws.on('message', (data) => void this.handleMessage(entry, data.toString()))
      ws.on('close', () => {
        clearTimeout(authTimer)
        this.sockets.delete(entry)
      })
      ws.on('error', () => {
        clearTimeout(authTimer)
        this.sockets.delete(entry)
      })
    })

    // AI events fan out to every authenticated socket (desktop sends as before)
    this.detachMirror?.()
    this.detachMirror = this.deps.ai.attachMirror((channel, payload) => {
      if (MIRRORED_CHANNELS.has(channel)) this.broadcast(channel, payload)
    })

    console.log(`[portal] listening on ${want.bind}:${this.port} (token auth on)`)
  }

  private stop(): void {
    this.detachMirror?.()
    this.detachMirror = null
    for (const s of this.sockets) {
      try {
        s.ws.close(1012, 'portal stopped')
      } catch {
        /* already gone */
      }
    }
    this.sockets.clear()
    this.wss?.close()
    this.wss = null
    this.server?.close()
    this.server = null
    this.runningWith = null
    this.port = 0
    console.log('[portal] stopped')
  }

  /** Settings-UI / preload view of the portal. Token included ONLY here
   *  (the desktop is the trusted side; the phone page gets it via its own
   *  login flow or the ?t= link). */
  status(): PortalStatus {
    const want = this.want()
    return {
      enabled: want.enabled,
      running: !!this.server,
      bind: this.runningWith?.bind ?? want.bind,
      port: this.runningWith?.port ?? want.port,
      token: want.token,
      url: this.server ? `${this.baseUrl()}/` : null,
      clients: this.sockets.size
    }
  }

  /** Mint a fresh token, persist it, and kick every socket (they must re-auth). */
  rotateToken(): string {
    const token = randomBytes(18).toString('base64url')
    const want = this.want()
    this.deps.settings.set({ portal: { ...want, token } })
    for (const s of this.sockets) {
      try {
        s.ws.send(JSON.stringify({ t: 'auth_fail', reason: 'token rotated' }))
        s.ws.close(4002, 'rotated')
      } catch {
        /* ignore */
      }
      s.authenticated = false
    }
    return token
  }

  private broadcast(channel: string, payload: unknown): void {
    const frame = JSON.stringify({ t: 'ev', c: channel, payload })
    for (const s of this.sockets) {
      if (s.authenticated && s.ws.readyState === 1) {
        try {
          s.ws.send(frame)
        } catch {
          /* socket died mid-send — close handler cleans up */
        }
      }
    }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/phone' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(PHONE_HTML)
      return
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, app: 'cronus-portal' }))
      return
    }
    // orb assets (three.js + generated glsl/config + the scene module) —
    // the phone page pulls them as real ES modules via its import map
    const asset = PORTAL_ASSETS[url.pathname]
    if (req.method === 'GET' && asset) {
      res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' })
      res.end(asset.body)
      return
    }
    // CRN-38: card media over the SAME auth'd door — see handleCardMedia.
    if (req.method === 'GET' && url.pathname === '/card-media') {
      this.handleCardMedia(req, res, url)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  }

  /** CRN-38: card bytes over the token-auth'd portal door. Cards are absolute
   *  paths anywhere on disk (show_card's trust model: the file on disk is the
   *  truth) — the token is the boundary, not a root folder. Range-aware
   *  streaming borrowed verbatim from CardMediaServer (CRN-31): plain HTTP
   *  Range is the one pattern that has never lost a video fight. */
  private handleCardMedia(req: IncomingMessage, res: ServerResponse, url: URL): void {
    try {
      const want = this.want()
      const tok = url.searchParams.get('t') ?? ''
      if (!want.token || !tok || !safeEqual(tok, want.token)) {
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.end('unauthorized')
        return
      }
      const p = url.searchParams.get('path') ?? ''
      // absolute-or-reject: a portal path is a full disk path (drive letter or
      // UNC), never relative — relative = 400, not a traversal surface.
      if (!p || !/^([A-Za-z]:[\\/]|\\\\)/.test(p)) {
        res.writeHead(400, { 'content-type': 'text/plain' })
        res.end('absolute path required')
        return
      }
      let st
      try {
        st = statSync(p)
      } catch {
        st = null
      }
      if (!st) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('card file missing')
        return
      }
      if (st.isDirectory()) {
        res.writeHead(400, { 'content-type': 'text/plain' })
        res.end('not a file')
        return
      }
      const ext = extname(p).toLowerCase()
      const type = PORTAL_MEDIA_MIME[ext] ?? 'application/octet-stream'
      const baseHeaders: Record<string, string> = {
        'content-type': type,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store'
      }
      const m = req.headers.range ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range) : null
      if (m && (m[1] || m[2])) {
        let start = m[1] ? parseInt(m[1], 10) : Math.max(0, st.size - parseInt(m[2], 10))
        let end = m[2] && m[1] ? parseInt(m[2], 10) : st.size - 1
        if (!Number.isFinite(start) || start < 0) start = 0
        end = Math.min(end, st.size - 1)
        if (start > end || start >= st.size) {
          res.writeHead(416, { 'content-range': `bytes */${st.size}` })
          res.end()
          return
        }
        res.writeHead(206, {
          ...baseHeaders,
          'content-range': `bytes ${start}-${end}/${st.size}`,
          'content-length': String(end - start + 1)
        })
        const stream = createReadStream(p, { start, end })
        stream.on('error', () => res.end())
        req.on('close', () => stream.destroy())
        stream.pipe(res)
        return
      }
      res.writeHead(200, { ...baseHeaders, 'content-length': String(st.size) })
      const stream = createReadStream(p)
      stream.on('error', () => res.end())
      req.on('close', () => stream.destroy())
      stream.pipe(res)
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(err instanceof Error ? err.message : String(err))
    }
  }

  private async handleMessage(entry: PendingSocket, raw: string): Promise<void> {
    let msg: { t?: string; id?: number; m?: string; params?: Record<string, unknown>; token?: string }
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }

    if (msg.t === 'auth') {
      const want = this.want()
      if (want.token && msg.token && safeEqual(String(msg.token), want.token)) {
        entry.authenticated = true
        entry.ws.send(JSON.stringify({ t: 'auth_ok' }))
      } else {
        entry.ws.send(JSON.stringify({ t: 'auth_fail', reason: 'token rejected' }))
        entry.ws.close(4003, 'bad token')
      }
      return
    }

    if (!entry.authenticated) {
      entry.ws.send(JSON.stringify({ t: 'res', id: msg.id ?? 0, ok: false, e: 'not authenticated' }))
      return
    }
    if (msg.t !== 'req' || !msg.m || typeof msg.id !== 'number') return

    // ── watchdog (CRN-10, 2026-12-25 night, Alan's ask: "put in a watchdog so
    // you can see the traffic") — every route call lands in a small rotating
    // log: time, method, duration, ok/err. Voice routes get payload sizes too.
    // File: %APPDATA%/CRONUS/portal-watchdog.log (~200KB cap, one .1 backup).
    const t0 = Date.now()
    try {
      const data = await this.route(msg.m, msg.params ?? {})
      this.watch(msg.m, Date.now() - t0, true, this.watchDetail(msg.m, msg.params ?? {}, data))
      entry.ws.send(JSON.stringify({ t: 'res', id: msg.id, ok: true, d: data ?? null }))
    } catch (err) {
      const e = err instanceof Error ? err.message : String(err)
      this.watch(msg.m, Date.now() - t0, false, e)
      entry.ws.send(JSON.stringify({ t: 'res', id: msg.id, ok: false, e }))
    }
  }

  /** Watchdog line writer — never throws into the request path. */
  private watch(method: string, ms: number, ok: boolean, detail: string): void {
    try {
      const dir = join(app.getPath('appData'), 'CRONUS')
      const file = join(dir, 'portal-watchdog.log')
      try {
        if (statSync(file).size > 200_000) renameSync(file, file + '.1')
      } catch { /* first write — no file yet */ }
      appendFileSync(file, `${new Date().toISOString()} ${ok ? 'OK ' : 'ERR'} ${method} ${ms}ms ${detail}\n`)
    } catch { /* watchdog is garnish; the request stands without it */ }
  }

  /** Per-method payload facts for the log (sizes only — no token/audio content). */
  private watchDetail(method: string, p: Record<string, unknown>, data: unknown): string {
    try {
      if (method === 'voice.transcribe') {
        const b64 = String(p.audio ?? '')
        const text = (data as { text?: string } | null)?.text ?? ''
        return `audioBytes=${Math.floor((b64.length * 3) / 4)} mime=${String(p.mime ?? '')} textLen=${text.length}`
      }
      if (method === 'voice.speak') {
        const wav = (data as { wav?: string } | null)?.wav ?? ''
        return `textLen=${String(p.text ?? '').length} wavBytes=${Math.floor((wav.length * 3) / 4)}`
      }
      if (method === 'ai.chat') return `mode=${String(p.mode ?? '')} msgs=${Array.isArray(p.messages) ? p.messages.length : 0}`
      return ''
    } catch { return '' }
  }

  /** The closed route table — every entry calls the same service method the
   *  IPC layer calls. Nothing else is reachable from a phone. */
  private async route(method: string, p: Record<string, unknown>): Promise<unknown> {
    const { ai, memory, tools, weather, stats, settings, stt, tts } = this.deps

    switch (method) {
      // ── sessions (MemoryService — same calls as ipc.ts) ──
      case 'sessions.list':
        return memory.listConversations()
      case 'sessions.active':
        return memory.activeConversationId()
      case 'sessions.switch':
        return memory.switchConversation(Number(p.id))
      case 'sessions.rename':
        return memory.renameConversation(Number(p.id), String(p.title ?? ''))
      // CRN-24: a deleted chat takes its cache territory with it — same
      // moment, on THIS door as well as the desktop ipc door.
      case 'sessions.delete': {
        this.deps.cache?.drop(Number(p.id))
        return memory.deleteConversation(Number(p.id))
      }
      // CRN-4 SPINE 5: the phone top bar groups chats by project folder
      case 'folders.list':
        return memory.listFolders()

      // CRN-40 (Alan's rulings, 2027-01-01): NAME-ONLY folder creation from
      // the phone. The root is hardcoded — cronusRoot()/portal-work — the
      // phone never supplies a path, only a name. Portal folders are ORDINARY
      // project folders: same machinery, persistent on disk and in the DB,
      // standing kit inherited. NOT cache: no synthetic territory, no TTL
      // ("do not cache delete like unfiled"). No Windows dirs — organs live
      // in the cronus folder structure (CRN-19 law).
      case 'folders.create': {
        const name = String(p.name ?? '').trim()
        if (!name) throw new Error('name required')
        if (name.length > 80) throw new Error('name too long (80 max)')
        if (/[\\/:*?"<>|]/.test(name) || name.includes('..') || name.startsWith('.'))
          throw new Error('name may not contain path characters')
        if (/[\x00-\x1f]/.test(name)) throw new Error('name may not contain control characters')
        if (memory.listFolders().some((f) => f.name.toLowerCase() === name.toLowerCase()))
          throw new Error('a folder with that name already exists')
        const dir = join(cronusRoot(), 'portal-work', name)
        mkdirSync(dir, { recursive: true })
        return memory.createFolder(name, [dir])
      }

      // CRN-40: file a chat into a folder (folderId null = unfiled) from the
      // phone — the same moveConversation the desktop door calls. Pure DB op.
      case 'sessions.move': {
        const id = Number(p.id)
        if (!Number.isFinite(id)) throw new Error('id required')
        const raw = p.folderId
        const folderId = raw === null || raw === undefined || raw === '' ? null : Number(raw)
        if (folderId !== null && !Number.isFinite(folderId)) throw new Error('folderId must be a number or null')
        // moveConversation fails SILENTLY on a missing folder — the door
        // must not inherit that silence (CRN-40 battery C shape).
        // CRN-44: the lane is never a destination from the phone either —
        // chats move OUT of it, but it takes event fires only.
        if (folderId !== null) {
          const target = memory.listFolders().find((f) => f.id === folderId)
          if (!target) throw new Error('folder not found')
          if (target.protected)
            throw new Error('the unattended lane takes event fires only — chats move out of it, never in')
        }
        memory.moveConversation(id, folderId)
        return memory.folderOf(id)
      }

      // ── history of the active session ──
      case 'history.get':
        return memory.history()
      case 'history.new':
        return memory.newConversation()

      // ── chat (streams back over the mirrored AI events) ──
      case 'ai.chat': {
        const req = p as unknown as Partial<ChatRequest>
        if (!req.requestId || typeof req.requestId !== 'string') throw new Error('requestId required')
        if (!Array.isArray(req.messages)) throw new Error('messages must be an array')
        // CRN-34 tolerance: req.mode (if an old tab still sends it) is ignored
        // — the harness runs every turn at full agent ability, no crash.
        // win = null: portal-initiated turns have no desktop window; the
        // mirror delivers every event to the socket instead.
        void ai.chat(null, req as ChatRequest)
        return req.requestId
      }
      case 'ai.abort':
        ai.abort(String(p.requestId ?? ''))
        return true

      // ── approvals (same resolver the IPC send path uses) ──
      case 'tools.respondApproval': {
        const decision = String(p.decision ?? '') as ApprovalDecision
        // CRN-4 SPINE 3: the four card options — the global 'always' is dead
        if (!['approve', 'folder', 'temp', 'deny'].includes(decision)) throw new Error('bad decision')
        ai.resolveApproval(String(p.approvalId ?? ''), decision)
        return true
      }

      // ── read-only conveniences ──
      case 'tools.list':
        return tools.defs().map((d) => ({ name: d.name, description: d.description }))
      case 'settings.public': {
        const s = settings.get()
        return {
          // NUKE: provider/model are gone — the page shows the library's
          // active brain label instead
          brain: (() => {
            const lib = s.modelLibrary
            const m = lib?.activeModelId
              ? lib.models.find((x) => x.id === lib.activeModelId)
              : undefined
            return m?.label ?? ''
          })(),
          userName: s.userName,
          locationLabel: s.location?.label ?? ''
        }
      }
      case 'weather.get':
        return weather.get()
      case 'system.stats':
        return stats.snapshot()
      case 'portal.ping':
        return { pong: Date.now(), id: randomUUID() }

      // ── voice (CRN-10 stage 2) — the SAME service instances the desktop
      // mic path uses (ipc.ts voice:transcribe → SttService; TtsService.
      // synthesize). One settings truth: engines, urls and voices live inside
      // the services; the phone page sends raw audio and raw text, nothing else.
      case 'voice.transcribe': {
        const b64 = String(p.audio ?? '')
        if (!b64) throw new Error('audio (base64) required')
        const buf = Buffer.from(b64, 'base64')
        return stt.transcribe(
          buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
          String(p.mime ?? 'audio/webm')
        )
      }
      case 'voice.speak': {
        const text = String(p.text ?? '')
        if (!text.trim()) throw new Error('text required')
        const r = await tts.synthesize(text)
        return { wav: Buffer.from(r.data).toString('base64'), mime: r.mime }
      }

      default:
        throw new Error(`unknown method: ${method}`)
    }
  }

  /** base URL for the running server, when up (used in logs / status) */
  baseUrl(): string | null {
    if (!this.server || !this.runningWith) return null
    const host = this.runningWith.bind === '0.0.0.0' ? 'localhost' : this.runningWith.bind
    return `http://${host}:${this.port}`
  }
}