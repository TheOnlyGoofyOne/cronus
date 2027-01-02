import { spawn, exec } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, type BrowserWindow } from 'electron'
import type { Attachment, McpPeerInfo } from '@shared/types'
import type { ToolDef } from '@shared/tools'
import { dataHome, cronusRoot } from '../dataPaths'

/**
 * The MCP layer — Cronus speaks MCP to every other tool on the machine.
 * Two transports, one peer registry:
 *  - stdio: spawn the peer executable, newline-delimited JSON-RPC 2.0 over
 *    stdin/stdout (our homegrown servers, external MCP servers…).
 *    Connected at boot — cheap, local, always there.
 *  - http: streamable-HTTP JSON-RPC POST (UE5's unreal-mcp on :8000).
 *    LAZY-connected — a closed editor must never jam the tool list, so the
 *    peer registers at boot and connects on first tool use.
 *
 * Peer tools merge into the ToolRegistry under their real names (`list_tickets`),
 * so the model calls them exactly like native tools and the UI already knows
 * how to render the call card. Same "merged, not wrapped" pattern as
 * AIService.skillsIndex() injecting skills per-turn.
 */

/** one peer entry in <userData>/mcp.json — both transports, one shape */
export interface McpPeer {
  id: string
  name: string
  transport: 'stdio' | 'http'
  /** stdio: the command line to spawn (e.g. "node <server>.mjs") */
  command?: string
  /** stdio: working directory for the child — some peers need files relative to their exe */
  cwd?: string
  /** http: the endpoint URL (e.g. "http://127.0.0.1:8000/mcp") */
  url?: string
  /** false = registered but hidden from the model (Settings toggle) */
  enabled?: boolean
  /** true = CORE peer (body parts — hands, eyes). Pinned on top in Settings,
   *  no Edit/Remove buttons — only the on/off flag. Guests can come and go;
   *  a core peer never leaves the family. */
  core?: boolean
}

/** live connection state for one peer, as shown in Settings */
export interface McpPeerState extends McpPeerInfo {
  status: 'connected' | 'offline' | 'connecting'
  error?: string
}

interface McpToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

/** peerId → every tool that peer exposed on its last successful tools/list */
interface PeerTools {
  tools: McpToolDef[]
}

/** pending JSON-RPC responses keyed by request id (stdio + http share this) */
interface PendingCall {
  resolve: (result: unknown) => void
  reject: (err: Error) => void
  /** for HTTP: the session header the response carried back */
  session?: string
}

export class McpClientService {
  private peers = new Map<string, McpPeer>()
  private states = new Map<string, McpPeerState>()
  private tools = new Map<string, PeerTools>()
  private pending = new Map<number, PendingCall>()
  private nextId = 1
  private sessions = new Map<string, string>() // peerId -> Mcp-Session-Id (http)
  private procs = new Map<string, ReturnType<typeof spawn>>()
  // THE SHARED-BUFFER BUG: one instance-level buffer fed EVERY stdio peer's
  // stdout into one soup — a chunk that landed between two peers' newline
  // scans could be dispatched to the wrong peer, dropping lines (hands lost
  // tools/list's 8th tool this way). Per-peer buffers, no shared state.
  private buffers = new Map<string, string>()
  private win: BrowserWindow | null = null

  constructor() {
    this.file = join(dataHome(), 'mcp.json') // CRN-19: organs live in the Cronus home
    this.load()
  }
  private file: string

  // ── persistence ────────────────────────────────────────────────────────────

  /** first-run tenants — CORE peers first (body parts: hands, future eyes), then guests.
   *  CRN-19: hands paths derive from the app root, so a home move can never
   *  strand the body part with a stale absolute path again. */
  private static defaultPeers(): McpPeer[] {
    // CRN-20: every homegrown server lives under mcp/ at the repo root.
    const handsDir = join(cronusRoot(), 'mcp', 'hands')
    // CRN-1 row 9: eyes is the perception body part — same shape, same home.
    const eyesDir = join(cronusRoot(), 'mcp', 'eyes')
    return [
    {
      id: 'hands',
      name: 'Hands',
      transport: 'stdio',
      core: true,
      command: 'C:\\Users\\TGO\\AppData\\Local\\Programs\\Python\\Python313\\python.exe ' + join(handsDir, 'hands_server.py'),
      cwd: handsDir
    },
    {
      id: 'eyes',
      name: 'Eyes',
      transport: 'stdio',
      core: true,
      command: 'C:\\Users\\TGO\\AppData\\Local\\Programs\\Python\\Python313\\python.exe ' + join(eyesDir, 'eyes_server.py'),
      cwd: eyesDir
    },
    {
      id: 'unreal-mcp',
      name: 'Unreal Engine (UE5)',
      transport: 'http',
      url: 'http://127.0.0.1:8000/mcp'
    },
    {
      // CRN-18 M1.5: Eunomia — the house of record. Path derives from the
      // app root (CRN-19 law): a home move can never strand it. CRN-20:
      // mcp/eunomia/ is the one homegrown-mcp folder.
      id: 'eunomia',
      name: 'Eunomia',
      transport: 'stdio',
      command: 'node ' + join(cronusRoot(), 'mcp', 'eunomia', 'server.mjs'),
      cwd: cronusRoot()
    }
    ]
  }

  private load(): void {
    let loaded: McpPeer[] = []
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { peers?: McpPeer[] }
        loaded = raw.peers ?? []
      } catch {
        /* corrupt file — start empty rather than crash the app */
      }
    }
    // seed missing tenants EVERY boot, not just first run: an empty file used to
    // stick forever (e.g. after a kill-the-tree restart persisted a cleared map)
    for (const def of McpClientService.defaultPeers()) {
      const existing = loaded.find((p) => p.id === def.id)
      // an explicit remove persists `enabled: false` — respect it; a missing
      // or partial entry gets refreshed from the defaults
      if (existing && existing.enabled !== false) {
        this.peers.set(def.id, { ...def, ...existing, core: def.core })
      } else if (!existing) {
        this.peers.set(def.id, def)
      }
    }
    this.persist()
  }

  private persist(): void {
    try {
      mkdirSync(dataHome(), { recursive: true })
      writeFileSync(this.file, JSON.stringify({ peers: [...this.peers.values()] }, null, 2))
    } catch {
      /* disk trouble shouldn't take the app down */
    }
  }

  // ── public API (IPC surface) ───────────────────────────────────────────────

  attachWindow(win: BrowserWindow): void {
    this.win = win
  }

  /** every registered peer with live connection state */
  list(): McpPeerState[] {
    return [...this.peers.values()].map((p) => ({
      ...p,
      status: this.states.get(p.id)?.status ?? 'connecting',
      error: this.states.get(p.id)?.error,
      toolCount: this.tools.get(p.id)?.tools.length ?? 0
    }))
  }

  /**
   * Add or update a peer, connect it, and report what came back. The Settings
   * "Test Connection" button lives here: connect() → tools/list → count.
   */
  async add(peer: McpPeer): Promise<McpPeerState> {
    this.peers.set(peer.id, peer)
    this.persist()
    return this.connect(peer.id)
  }

  async remove(id: string): Promise<void> {
    // core peers are never removed — Remove degrades to Disable (hidden from
    // the model, config kept). The family doesn't lose body parts.
    const def = McpClientService.defaultPeers().find((d) => d.id === id)
    if (def?.core) {
      this.peers.set(id, { ...def, enabled: false })
      this.persist()
      this.refreshTools()
      return
    }
    this.peers.delete(id)
    this.tools.delete(id)
    this.states.delete(id)
    this.sessions.delete(id)
    this.killProc(id)
    this.persist()
    this.refreshTools()
  }

  /** per-peer on/off flag — off hides its tools from the model, keeps config */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const p = this.peers.get(id)
    if (!p) return
    p.enabled = enabled
    this.persist()
    this.refreshTools()
  }

  async test(id: string): Promise<McpPeerState> {
    return this.connect(id)
  }

  // ── boot ───────────────────────────────────────────────────────────────────

  /** called once at startup after IPC registration */
  async init(): Promise<void> {
    for (const peer of this.peers.values()) {
      if (peer.enabled === false) {
        this.states.set(peer.id, { ...peer, status: 'offline', error: 'disabled in settings' })
        continue
      }
      if (peer.transport === 'stdio') {
        // THE ORPHAN SWEEP: a previous Cronus life (crash, //F, kill) leaks its
        // stdio children — before-quit never runs. Sweeping BEFORE spawn means
        // we never end up with two hands servers (2026-12-22: two PIDs, one
        // ghost). Kill-orphans-then-spawn-fresh is the Kokoro "is it already
        // up?" check, inverted: scripts here are ours alone, no shared service.
        // THE RACE (2026-12-22, caught same night): the sweep is a PowerShell
        // subprocess that takes 1-2s to get going — fire-and-forget meant it
        // landed AFTER the fresh spawn and killed the new child instead of the
        // orphan. It must AWAIT completion before we spawn.
        await sweepOrphans(peer)
        // bare spawn — kill() now actually kills the peer (no cmd.exe in between)
        void this.connect(peer.id)
      }
      // http peers stay lazy — connect() fires on first tool use
    }
  }

  /**
   * Called from app 'before-quit': kill every stdio child we spawned so a clean
   * quit leaves ZERO orphans. (Kokoro is deliberately NOT here — it's a
   * separately-managed persistent service, not an MCP child.)
   */
  shutdown(): void {
    for (const id of [...this.procs.keys()]) {
      this.killProc(id)
    }
  }

  // ── the JSON-RPC core ──────────────────────────────────────────────────────

  /** send one request and await its response */
  private request(
    transport: McpPeer,
    method: string,
    params: Record<string, unknown>,
    session?: string
  ): Promise<{ result: unknown; session?: string }> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${transport.id}: ${method} timed out after 8s`))
      }, 8000)
      this.pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer)
          resolve({ result })
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        }
      })
      const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      if (transport.transport === 'stdio') {
        const proc = this.procs.get(transport.id)
        const stdin = proc?.stdin
        if (!stdin?.writable) {
          // child died (electron //F takes the whole process tree) — drop the
          // stale entry so the next test()/callTool() respawns a fresh child
          this.procs.delete(transport.id)
          this.pending.delete(id)
          reject(new Error(`${transport.id}: stdio process not running`))
          return
        }
        stdin.write(msg + '\n')
      } else {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        }
        // session from the caller OR the stored map — httpPost stores the
        // Mcp-Session-Id the moment it parses one (before resolve), so the
        // NEXT request in a connect() chain must read it back from here
        const sess = session ?? this.sessions.get(transport.id)
        if (sess) headers['Mcp-Session-Id'] = sess
        const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
        void this.httpPost(transport.id, transport.url ?? '', body, headers).then(
          ({ text, sessionId }) => {
            // NOTE: the session is already stored inside httpPost (before
            // resolve) — a .then() here would race connect()'s NEXT request.
            // Kept as a belt-and-braces no-op for clarity.
            void sessionId
            this.dispatchMessage(transport.id, text)
          },
          (err: Error) => {
            this.pending.delete(id)
            reject(err)
          }
        )
      }
    })
  }

  /**
   * fire an HTTP POST, parsing either a JSON body or an SSE event stream.
   * BUG #4 (the 8s ghost-timeout): this used to be exec()-based, which only
   * fires its callback when the PROCESS EXITS. UE5 answers initialize with an
   * SSE stream that stays open — curl sat until -m 10, our 8s timer fired
   * first, and the response landed on a dead promise: "timed out after 8s"
   * even though curl had succeeded. Fix: spawn + stream-parse; every `data:`
   * line goes straight to dispatchMessage() the moment it arrives, so the
   * pending promise resolves while the stream is still open.
   */
  private httpPost(
    peerId: string,
    url: string,
    body: string,
    headers: Record<string, string>
  ): Promise<{ text: string; sessionId?: string }> {
    return new Promise((resolve, reject) => {
      // body travels via a temp file — quoting JSON inside a shell string is pain
      const tmp = join(app.getPath('temp'), `cronus-mcp-${Date.now()}.json`)
      try {
        writeFileSync(tmp, body)
      } catch (e) {
        reject(e as Error)
        return
      }
      const args = ['-s', '-m', '10', '-X', 'POST', url]
      for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`)
      args.push('--data-binary', `@${tmp}`, '-D', `${tmp}.headers`)
      const proc = spawn('curl', args, { windowsHide: true })
      let out = ''
      let settled = false
      const finish = (err: Error | null) => {
        if (settled) return
        settled = true
        let sessionId: string | undefined
        if (existsSync(`${tmp}.headers`)) {
          const raw = readFileSync(`${tmp}.headers`, 'utf8')
          // only the FIRST header block — an SSE body below may contain lookalikes
          const head = raw.split(/\r?\n\r?\n/)[0] ?? ''
          const m = head.match(/mcp-session-id:\s*([^\r\n]+)/i)
          sessionId = m?.[1]?.trim()
          // store the session BEFORE resolving the promise: connect() fires its
          // next request the moment this promise resolves, and a .then() in
          // request() would run one microtask too late (BUG #4d — the 400
          // "Missing required Mcp-Session-Id" on tools/list).
          if (sessionId) this.sessions.set(peerId, sessionId)
        }
        try {
          unlinkSync(tmp)
          unlinkSync(`${tmp}.headers`)
        } catch {
          /* best-effort cleanup */
        }
        if (err) reject(err)
        else resolve({ text: out, sessionId })
      }
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk: string) => {
        out += chunk
      })
      proc.on('error', (err) => finish(err))
      proc.on('close', () => {
        // BUG #4b: the response may be RAW pretty-printed JSON (multi-line, no
        // `data: ` prefix) — a per-line `data:` filter skips every line of the
        // body, the pending promise never resolves, and the 8s timer kills it
        // even though curl succeeded in ~350ms. dispatchMessage() already
        // handles both plain JSON and `data:` frames, so hand it the whole
        // body once the stream closes.
        this.dispatchMessage(peerId, out)
        finish(null)
      })
    })
  }

  /** route one decoded JSON-RPC message (notification or response) */
  private dispatchMessage(peerId: string, text: string): void {
    // BUG #4c: UE5 answers with PRETTY-PRINTED JSON — `{` on its own line,
    // keys below, `}` at the end. A line-by-line parser sees three fragments,
    // none parseable, the response is eaten, and the 8s timer kills a promise
    // whose answer already arrived. So: greedy-parse from the first `{` to the
    // last `}` first; fall back to per-line (SSE `data:` frames stay on that
    // path — they are single-line by spec).
    const first = text.indexOf('{')
    const last = text.lastIndexOf('}')
    if (first !== -1 && last > first) {
      try {
        this.routeJsonMessage(peerId, text.slice(first, last + 1))
        return
      } catch {
        /* fall through to per-line handling */
      }
    }
    for (const line of text.split(/\r?\n/)) {
      const json = line.startsWith('data: ') ? line.slice(6) : line
      if (!json.trim() || !json.startsWith('{')) continue
      try {
        this.routeJsonMessage(peerId, json)
      } catch {
        /* partial/garbage line — stdio buffering handles the rest */
      }
    }
  }

  /** parse + route ONE complete JSON-RPC message object */
  private routeJsonMessage(peerId: string, json: string): void {
    const msg = JSON.parse(json) as {
      id?: number
      result?: unknown
      error?: { message: string }
    }
    if (msg.id === undefined) return // server→client notification, ignore
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message))
    else p.resolve(msg.result)
  }

  // ── one peer's lifecycle ───────────────────────────────────────────────────

  /** stdio: spawn + handshake. http: stateless handshake per call. */
  private async connect(id: string): Promise<McpPeerState> {
    const peer = this.peers.get(id)
    if (!peer) throw new Error(`unknown peer ${id}`)
    this.states.set(id, { ...peer, status: 'connecting' })
    this.refreshTools()
    try {
      if (peer.transport === 'stdio') {
        await this.spawnAndHandshake(peer)
      } else {
        await this.request(peer, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'cronus', version: '1.0' }
        })
      }
      const list = await this.request(peer, 'tools/list', {})
      const tools: McpToolDef[] = (
        (list.result as { tools?: McpToolDef[] })?.tools ?? []
      ).map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema ?? { type: 'object' }
      }))
      this.tools.set(id, { tools })
      const state: McpPeerState = { ...peer, status: 'connected', toolCount: tools.length }
      this.states.set(id, state)
      this.refreshTools()
      return state
    } catch (e) {
      const state: McpPeerState = {
        ...peer,
        status: 'offline',
        error: (e as Error).message,
        toolCount: this.tools.get(id)?.tools.length ?? 0
      }
      this.states.set(id, state)
      this.refreshTools()
      return state
    }
  }

  /** stdio peers: spawn the process, wire stdout, handshake, list tools */
  private async spawnAndHandshake(peer: McpPeer): Promise<void> {
    this.killProc(peer.id)
    const [cmd, ...args] = (peer.command ?? '').trim().split(/\s+/).filter(Boolean)
    if (!cmd) throw new Error('stdio peer has no command')
    // NO shell: true — with a shell, proc.kill() SIGTERMs cmd.exe and the real
    // peer child SURVIVES as an orphan. Spawn bare: kill() then
    // actually kills the peer.
    const proc = spawn(cmd, args, {
      windowsHide: true,
      cwd: peer.cwd || undefined
    })
    this.procs.set(peer.id, proc)
    // THE 9s-ZOMBIE BUG (fixed twice, logged forever): this net used to kill
    // the child FIRST and check status SECOND — so a healthy child got shot at
    // t+9s ("process exited (signal)"). Now it checks FIRST: a child that
    // answered (connected state) is left alone; only a never-answered child
    // is killed, so we never leak zombies.
    const zombieNet = setTimeout(() => {
      if (this.procs.get(peer.id) !== proc) return
      const s = this.states.get(peer.id)
      if (s && s.status === 'connecting') {
        this.killProc(peer.id)
        s.status = 'offline'
        s.error = 'no answer from child (check the command path)'
        this.refreshTools()
      }
    }, 9000)
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      this.buffers.set(peer.id, (this.buffers.get(peer.id) ?? '') + chunk)
      let buf = this.buffers.get(peer.id) ?? ''
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.trim()) this.dispatchMessage(peer.id, line)
      }
      this.buffers.set(peer.id, buf)
    })
    proc.on('exit', (code, signal) => {
      clearTimeout(zombieNet)
      // IDENTITY GUARD (kill/spawn race, found 2027-01-01): a killed previous
      // child's exit event can land AFTER a fresh spawn replaced the map
      // entry — deleting blindly wipes the NEW child's registry slot and
      // mislabels the state, leaving a living orphan the client forgets while
      // the tile reads red and every call says "stdio process not running".
      // Same family as the 9s-zombie bug: only act if the entry is THIS proc.
      if (this.procs.get(peer.id) !== proc) return
      this.procs.delete(peer.id)
      const s = this.states.get(peer.id)
      if (s) {
        s.status = 'offline'
        s.error = `process exited (${code ?? signal ?? '?'})`
        this.refreshTools()
      }
    })
    proc.on('error', (err) => {
      clearTimeout(zombieNet)
      if (this.procs.get(peer.id) !== proc) return
      const s = this.states.get(peer.id)
      if (s) {
        s.status = 'offline'
        s.error = err.message
        this.refreshTools()
      }
    })
    await this.request(peer, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'cronus', version: '1.0' }
    })
  }

  private killProc(id: string): void {
    const proc = this.procs.get(id)
    if (proc) {
      proc.kill()
      this.procs.delete(id)
    }
  }

  // ── tool exposure (the ToolRegistry merge) ─────────────────────────────────

  /** push() so AIService can pull merged MCP tools on every request */
  private onToolsChanged: (() => void) | null = null
  setOnToolsChanged(fn: () => void): void {
    this.onToolsChanged = fn
  }

  private refreshTools(): void {
    // THE QUIT-TIME JS ERROR (2026-12-22, Alan saw the dialog twice): shutdown
    // kills the stdio children, their exit handlers fire DURING window
    // teardown, and webContents.send on a destroyed window throws
    // "Object has been destroyed". Guard the send — a dying app has nobody
    // left to notify anyway.
    try {
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send('mcp:peer-status', this.list())
      }
    } catch {
      // window mid-teardown — nothing to notify
    }
    this.onToolsChanged?.()
  }

  /** does any enabled+connected peer own this tool? (AIService exec routing) */
  hasTool(name: string): boolean {
    return this.findOwner(name) !== null
  }

  /**
   * Resolve a call name to its owning peer + bare tool name. Models use BOTH
   * conventions: the bare name (`list_projects`, what we advertise) AND the
   * fully-qualified MCP convention (`mcp__<peer>__<tool>`, which
   * Qwen4 invented on its own — the "No tool named mcp__…" bug).
   * Accept both; strip the prefix on match.
   */
  findOwner(
    name: string
  ): { peerId: string; bareName: string } | null {
    for (const [peerId, tools] of this.tools) {
      const peer = this.peers.get(peerId)
      if (peer?.enabled === false) continue
      const bare = name.replace(/^mcp__(?:[a-z0-9-]+__)?/i, '')
      if (tools.tools.some((t) => t.name === name) || tools.tools.some((t) => t.name === bare)) {
        return { peerId, bareName: bare }
      }
    }
    return null
  }

  /** every tool from every ENABLED+connected peer, as ToolDefs for the model */
  mcpToolDefs(): ToolDef[] {
    const defs: ToolDef[] = []
    for (const [peerId, tools] of this.tools) {
      const peer = this.peers.get(peerId)
      if (!peer || peer.enabled === false) continue
      for (const t of tools.tools) {
        defs.push({
          name: t.name,
          description: `${t.description} [mcp:${peerId}]`,
          inputSchema: t.inputSchema ?? { type: 'object' },
          sensitive: false
        })
      }
    }
    return defs
  }

  /** run a tool call against its owning peer (stdio or http) */
  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    return (await this.callToolRich(name, args)).text
  }

  /**
   * CRN-1 eyes: same call, but image content blocks survive. Tool messages
   * are string-only in the OpenAI dialect, so AIService injects the images
   * as a user-message attachment right after the tool result — openai.ts
   * already renders user attachments as image_url parts. Eyes' frames ride
   * that proven path instead of inventing a new wire shape (Q1 ruling).
   */
  async callToolRich(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; images: Attachment[] }> {
    // resolve via findOwner — accepts bare AND mcp__peer__tool qualified names
    const owner = this.findOwner(name)
    if (owner) {
      const peer = this.peers.get(owner.peerId)
      if (peer) {
        // lazy-connect http peers on first use
        if (peer.transport === 'http' && !this.sessions.has(owner.peerId)) {
          await this.connect(owner.peerId)
        }
        const result = await this.request(peer, 'tools/call', {
          name: owner.bareName,
          arguments: args
        })
        return this.formatToolResultRich(
          (result.result as Record<string, unknown>) ?? result,
          owner.bareName
        )
      }
    }
    throw new Error(`MCP tool "${name}" not found on any peer`)
  }

  /** MCP tool results are {content:[{type,text|image}]} — text flattens to
   *  strings; image blocks become Attachments (the eyes frame path). */
  private formatToolResultRich(
    result: Record<string, unknown>,
    toolName: string
  ): { text: string; images: Attachment[] } {
    const content = result.content as Array<Record<string, unknown>> | undefined
    if (Array.isArray(content)) {
      const texts: string[] = []
      const images: Attachment[] = []
      for (const c of content) {
        if (c.type === 'text' && typeof c.text === 'string' && c.text) {
          texts.push(c.text)
        } else if (c.type === 'image' && typeof c.data === 'string' && c.data) {
          images.push({
            id: randomUUID(),
            name: `${toolName}.png`,
            mime: typeof c.mimeType === 'string' ? c.mimeType : 'image/png',
            kind: 'image',
            data: c.data,
            // base64 -> decoded byte count (Attachment.size is the UI's truth)
            size: Math.floor((c.data.length * 3) / 4)
          })
        }
      }
      if (texts.length || images.length) return { text: texts.join('\n'), images }
    }
    return { text: JSON.stringify(result).slice(0, 2000), images: [] }
  }
}

/**
 * Kill OS-level orphans of a stdio peer's script (left by a previous Cronus
 * life). ONLY touches python/node processes whose command line names the
 * peer's script — exes that double as shared services are never swept.
 * Best-effort: fires and forgets, never blocks boot. Only called at init(),
 * before this instance spawns anything.
 */
function sweepOrphans(peer: McpPeer): Promise<void> {
  const script = /([\w.-]+\.(?:py|js|cjs|mjs))\b/i.exec(peer.command ?? '')?.[1]
  if (!script) return Promise.resolve()
  const ps =
    `Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe' OR Name='node.exe'" | ` +
    `Where-Object { $_.CommandLine -like '*${script}*' } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  // Resolves when PowerShell exits (or instantly on spawn failure) — the
  // caller MUST await before spawning, or the sweep kills the fresh child.
  return new Promise((resolve) => {
    try {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        windowsHide: true,
        stdio: 'ignore'
      })
      p.on('close', () => resolve())
      p.on('error', () => resolve())
    } catch {
      resolve()
    }
  })
}