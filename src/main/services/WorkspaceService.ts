import { app, shell, type BrowserWindow } from 'electron'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { existsSync, watch, type FSWatcher } from 'fs'
import { promises as fs } from 'fs'
import { homedir } from 'os'
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'path'
import { IPC } from '@shared/ipc'
import type { FileNode, TerminalChunk, TerminalInfo } from '@shared/types'
import type { SettingsService } from './SettingsService'

/** dirs never shown in the tree / walked by project_tree — noise + huge */
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.parcel-cache',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'venv',
  '.venv',
  'env',
  'target',
  'bin',
  'obj',
  '.idea',
  '.vscode',
  '.gradle',
  'vendor',
  'Pods',
  '.DS_Store'
])

const MAX_TREE_ENTRIES = 4000
const MAX_FILE_BYTES = 2_000_000 // 2 MB — refuse to load anything larger in the editor
/** control-char sentinel PowerShell echoes after each command completes */
const STX = ''
const ETX = ''

/**
 * Owns the agent's project workspace: the root folder, sandboxed file
 * operations for the Studio editor + tree, a recursive change watcher, and
 * a persistent PowerShell terminal shared by the UI terminal and the agent's
 * run_command tool. One instance, created at startup.
 */
export class WorkspaceService {
  private getWindow: () => BrowserWindow | null = () => null
  private watcher: FSWatcher | null = null
  private watchDebounce: ReturnType<typeof setTimeout> | null = null
  /** every live terminal session, keyed by id. The 'primary' one is shared
   *  with the agent's run_command tool; extra ones are UI-only. */
  private terminals = new Map<string, TerminalSession>()
  /** stable human titles per terminal id (survive a reset/respawn) */
  private termTitles = new Map<string, string>()
  private termTitleSeq = 0
  private termIdSeq = 0
  private static readonly PRIMARY = 'primary'
  /** runtime Studio root move (folder picker) — the persisted workspaceRoot
   *  setting is gone (CRN-4 ruling 5); this lives for the session only */
  private rootOverride?: string

  constructor(private readonly settings: SettingsService) {}

  /** wired at registerIpc time so async terminal/watcher output can reach the UI */
  attachWindow(getWindow: () => BrowserWindow | null): void {
    this.getWindow = getWindow
  }

  // ── root ────────────────────────────────────────────────────────────────

  /** the effective Studio root, created on disk if missing.
   *  CRN-4 SPINE 2: the global workspaceRoot SETTING is dead (ruling 5) —
   *  this is Studio plumbing only now; the agent's reach is per-folder
   *  territory. A runtime pick (Studio "Open Folder") still moves it via
   *  setRoot, held in memory for the session. */
  async getRoot(): Promise<string> {
    const root =
      this.rootOverride && isAbsolute(this.rootOverride)
        ? normalize(this.rootOverride)
        : this.defaultRoot()
    if (!existsSync(root)) {
      try {
        await fs.mkdir(root, { recursive: true })
      } catch {
        /* fall through — callers surface a clear error on first use */
      }
    }
    return root
  }

  private defaultRoot(): string {
    let docs: string
    try {
      docs = app.getPath('documents')
    } catch {
      docs = join(homedir(), 'Documents')
    }
    return join(docs, 'CRONUS Projects')
  }

  /** move the Studio root (folder picker) — in-memory for the session;
   *  the persisted workspaceRoot setting is gone (CRN-4 ruling 5) */
  async setRoot(dir: string): Promise<string> {
    const root = normalize(dir)
    await fs.mkdir(root, { recursive: true })
    this.rootOverride = root
    this.stopWatching() // re-attaches to the new root on next tree()
    // every terminal is rooted at the old folder — kill them so they respawn
    // in the new workspace on next use
    for (const t of this.terminals.values()) t.dispose()
    this.terminals.clear()
    this.termTitles.clear()
    this.termTitleSeq = 0
    this.termIdSeq = 0
    return root
  }

  /**
   * Resolve a path inside the workspace. Relative paths join the root;
   * absolute paths are honored (the agent may work outside), but Studio file
   * ops pass sandbox=true to forbid escaping the root.
   */
  async resolve(input: string, sandbox = false): Promise<string> {
    const root = await this.getRoot()
    const raw = String(input).trim().replace(/^["']|["']$/g, '')
    const abs = isAbsolute(raw) ? normalize(raw) : normalize(join(root, raw))
    if (sandbox) {
      const rel = relative(root, abs)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error('Path is outside the workspace folder.')
      }
    }
    return abs
  }

  /** POSIX-relative path from the root, for FileNode.path */
  private async rel(abs: string): Promise<string> {
    const root = await this.getRoot()
    return relative(root, abs).split(sep).join('/')
  }

  // ── file tree / ops ───────────────────────────────────────────────────────

  /** the workspace file tree, one level lazily-expandable at a time */
  async tree(): Promise<{ root: string; nodes: FileNode[] }> {
    const root = await this.getRoot()
    this.startWatching(root)
    const counter = { n: 0 }
    const nodes = await this.readDir(root, counter, 0)
    return { root, nodes }
  }

  private async readDir(dir: string, counter: { n: number }, depth: number): Promise<FileNode[]> {
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const dirs: FileNode[] = []
    const files: FileNode[] = []
    for (const e of entries) {
      if (counter.n >= MAX_TREE_ENTRIES) break
      if (e.name.startsWith('.') && IGNORED_DIRS.has(e.name)) continue
      if (e.isDirectory() && IGNORED_DIRS.has(e.name)) continue
      counter.n++
      const abs = join(dir, e.name)
      const node: FileNode = { name: e.name, path: await this.rel(abs), kind: e.isDirectory() ? 'dir' : 'file' }
      if (e.isDirectory()) {
        // eagerly expand the top two levels so the tree feels instant
        if (depth < 2) node.children = await this.readDir(abs, counter, depth + 1)
        dirs.push(node)
      } else {
        files.push(node)
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name))
    files.sort((a, b) => a.name.localeCompare(b.name))
    return [...dirs, ...files]
  }

  /**
   * A compact, indented text tree for the agent to orient itself in a
   * project. Skips build/dependency dirs; capped so it never floods context.
   */
  async textTree(startRel = '', maxDepth = 4, maxLines = 400): Promise<string> {
    const base = startRel ? await this.resolve(startRel) : await this.getRoot()
    const lines: string[] = []
    const walk = async (dir: string, depth: number, prefix: string): Promise<void> => {
      if (depth > maxDepth || lines.length >= maxLines) return
      let entries: import('fs').Dirent[]
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      const dirs = entries.filter((e) => e.isDirectory() && !IGNORED_DIRS.has(e.name))
      const files = entries.filter((e) => e.isFile())
      const ordered = [...dirs, ...files].sort((a, b) => a.name.localeCompare(b.name))
      for (const e of ordered) {
        if (lines.length >= maxLines) {
          lines.push(`${prefix}… (truncated)`)
          return
        }
        lines.push(`${prefix}${e.isDirectory() ? '📁 ' : '   '}${e.name}`)
        if (e.isDirectory()) await walk(join(dir, e.name), depth + 1, prefix + '  ')
      }
    }
    await walk(base, 1, '')
    return lines.length ? `${base}\n${lines.join('\n')}` : `${base}\n(empty)`
  }

  /** expand a single directory on demand (tree lazy-load) */
  async listDir(relPath: string): Promise<FileNode[]> {
    const abs = await this.resolve(relPath, true)
    return this.readDir(abs, { n: 0 }, 2) // depth 2 → children are leaves unless expanded
  }

  async readFile(relPath: string): Promise<{ content: string; truncated: boolean }> {
    const abs = await this.resolve(relPath, true)
    const stat = await fs.stat(abs)
    if (stat.size > MAX_FILE_BYTES) {
      return { content: `[This file is ${(stat.size / 1_000_000).toFixed(1)} MB — too large to open in the editor.]`, truncated: true }
    }
    const buf = await fs.readFile(abs)
    return { content: buf.toString('utf-8'), truncated: false }
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const abs = await this.resolve(relPath, true)
    await fs.mkdir(dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf-8')
  }

  /** create an empty file or a folder; returns the new relative path */
  async create(relPath: string, kind: 'file' | 'dir'): Promise<string> {
    const abs = await this.resolve(relPath, true)
    if (existsSync(abs)) throw new Error('Already exists.')
    if (kind === 'dir') await fs.mkdir(abs, { recursive: true })
    else {
      await fs.mkdir(dirname(abs), { recursive: true })
      await fs.writeFile(abs, '', 'utf-8')
    }
    return this.rel(abs)
  }

  async rename(relPath: string, nextName: string): Promise<string> {
    const abs = await this.resolve(relPath, true)
    const dest = join(dirname(abs), basename(nextName))
    await fs.rename(abs, dest)
    return this.rel(dest)
  }

  /** move a file/folder to the Recycle Bin (recoverable) */
  async trash(relPath: string): Promise<void> {
    const abs = await this.resolve(relPath, true)
    await shell.trashItem(abs)
  }

  /**
   * Open a file chosen from anywhere on disk. If it lives inside the current
   * workspace, just return its relative path; otherwise switch the root to the
   * file's folder so the tree, sandbox and terminals stay consistent.
   */
  async openExternalFile(
    abs: string
  ): Promise<{ root: string; relPath: string; switchedRoot: boolean }> {
    const root = await this.getRoot()
    const rel = relative(root, abs)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return { root, relPath: rel.split(sep).join('/'), switchedRoot: false }
    }
    const newRoot = await this.setRoot(dirname(abs))
    return { root: newRoot, relPath: basename(abs), switchedRoot: true }
  }

  async reveal(relPath?: string): Promise<void> {
    const abs = relPath ? await this.resolve(relPath, true) : await this.getRoot()
    if (existsSync(abs)) shell.showItemInFolder(abs)
  }

  // ── change watcher ────────────────────────────────────────────────────────

  private startWatching(root: string): void {
    if (this.watcher) return
    try {
      this.watcher = watch(root, { recursive: true }, () => {
        if (this.watchDebounce) clearTimeout(this.watchDebounce)
        this.watchDebounce = setTimeout(() => {
          const win = this.getWindow()
          if (win && !win.isDestroyed()) win.webContents.send(IPC.FILES_CHANGED)
        }, 250)
      })
    } catch {
      /* recursive watch unsupported here — the UI can still refresh manually */
    }
  }

  private stopWatching(): void {
    this.watcher?.close()
    this.watcher = null
  }

  // ── terminal ──────────────────────────────────────────────────────────────

  /** stream a terminal chunk to the renderer */
  private readonly emitToWindow = (chunk: TerminalChunk): void => {
    const win = this.getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(IPC.TERM_DATA, chunk)
  }

  /** spawn a brand-new shell for `id`, remembering a stable title for it */
  private async spawnTerminal(id: string): Promise<TerminalSession> {
    const root = await this.getRoot()
    let title = this.termTitles.get(id)
    if (!title) {
      title = `pwsh ${++this.termTitleSeq}`
      this.termTitles.set(id, title)
    }
    const session = new TerminalSession(id, title, root, this.emitToWindow)
    this.terminals.set(id, session)
    return session
  }

  /** get the session for `id`, respawning it if it never existed or died */
  private async ensure(id: string): Promise<TerminalSession> {
    const existing = this.terminals.get(id)
    if (existing && !existing.dead) return existing
    existing?.dispose()
    return this.spawnTerminal(id)
  }

  private ensurePrimary(): Promise<TerminalSession> {
    return this.ensure(WorkspaceService.PRIMARY)
  }

  /** every live terminal (ensures the shared primary exists first) */
  async terminalList(): Promise<TerminalInfo[]> {
    await this.ensurePrimary()
    return [...this.terminals.values()].map((t) => ({ id: t.id, title: t.title, cwd: t.cwd }))
  }

  /** legacy single-terminal entrypoint — returns the primary shell's cwd */
  async terminalStart(): Promise<string> {
    const term = await this.ensurePrimary()
    return term.cwd
  }

  /** open an additional UI terminal, returning its metadata */
  async terminalCreate(): Promise<TerminalInfo> {
    const id = `t${++this.termIdSeq}`
    const term = await this.spawnTerminal(id)
    return { id: term.id, title: term.title, cwd: term.cwd }
  }

  /** a line typed into a terminal (output streams over TERM_DATA) */
  async terminalInput(id: string, command: string): Promise<void> {
    const term = await this.ensure(id)
    void term.exec(command).catch(() => {})
  }

  /** hard reset: kill and respawn the shell in the workspace root */
  async terminalReset(id: string): Promise<string> {
    this.terminals.get(id)?.dispose()
    this.terminals.delete(id)
    const term = await this.ensure(id)
    return term.cwd
  }

  /** close & dispose a terminal. The shared primary is reset, never removed. */
  async terminalClose(id: string): Promise<void> {
    if (id === WorkspaceService.PRIMARY) {
      await this.terminalReset(id)
      return
    }
    this.terminals.get(id)?.dispose()
    this.terminals.delete(id)
    this.termTitles.delete(id)
  }

  /**
   * Run a command for the agent: it streams into the same UI terminal AND the
   * captured output is returned. Uses an IDLE timeout, not a fixed one, so a
   * long-but-active build (npm install, pip, cargo, docker) runs as long as it
   * keeps producing output — only a genuinely stuck command is cut off (and the
   * shell is then respawned). `background:true` starts it without waiting (dev
   * servers, watchers) so the loop isn't blocked.
   */
  async agentRun(command: string, background = false): Promise<string> {
    const term = await this.ensurePrimary()
    if (background) return term.runBackground(command)
    const out = await term.exec(command)
    return out.trim() || '(command produced no output)'
  }

  dispose(): void {
    this.stopWatching()
    for (const t of this.terminals.values()) t.dispose()
    this.terminals.clear()
  }
}

/**
 * A persistent PowerShell process fed commands line-by-line over stdin.
 * After each command we echo a control-char sentinel carrying the exit code
 * and new working directory, which lets us (a) detect completion, (b) track
 * cwd, and (c) capture per-command output for the agent — all without a PTY.
 */
interface TermEntry {
  marker: string
  capture: string
  resolve: (out: string) => void
  idleTimer: ReturnType<typeof setTimeout> | null
  hardTimer: ReturnType<typeof setTimeout> | null
}

/** no output for this long on a foreground command → assume it's stuck */
const IDLE_TIMEOUT_MS = 180_000
/** absolute ceiling for any single foreground command */
const HARD_TIMEOUT_MS = 1_200_000

class TerminalSession {
  private proc: ChildProcessWithoutNullStreams
  cwd: string
  private seq = 0
  private queue: TermEntry[] = []
  private buffer = ''
  private disposed = false
  /** detached long-lived children (dev servers) — killed on dispose */
  private bgProcs = new Set<ChildProcessWithoutNullStreams>()

  constructor(
    readonly id: string,
    readonly title: string,
    root: string,
    private readonly onData: (chunk: TerminalChunk) => void
  ) {
    this.cwd = root
    // -ExecutionPolicy Bypass so the agent can run project build scripts (.ps1,
    // npm/pnpm shims) without a policy prompt; -Command - reads stdin line by
    // line with no prompt/echo noise (see cronus-project memory).
    this.proc = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-Command', '-'],
      { cwd: root, windowsHide: true }
    )
    this.proc.stdout.setEncoding('utf-8')
    this.proc.stderr.setEncoding('utf-8')
    this.proc.stdout.on('data', (d: string) => this.onStdout(d))
    this.proc.stderr.on('data', (d: string) => this.onStderr(d))
    this.proc.on('exit', () => {
      // free every waiter so the agent loop never hangs on a dead shell
      for (const e of this.queue) {
        this.clearTimers(e)
        e.resolve(e.capture + '\n[terminal exited]')
      }
      this.queue = []
      if (!this.disposed) this.emit({ data: '\n[terminal exited]\n', stream: 'system' })
    })
    // silence the default `PS C:\...>` prompt — we render our own
    this.proc.stdin.write("function prompt { '' }\n")
    this.emit({ data: `Workspace: ${root}\n`, stream: 'system' })
  }

  /** true once the shell has crashed / been killed — triggers a respawn */
  get dead(): boolean {
    return this.disposed || this.proc.exitCode !== null || this.proc.killed
  }

  /** tag every chunk with this session's id before it reaches the renderer */
  private emit(partial: Omit<TerminalChunk, 'id'>): void {
    this.onData({ id: this.id, ...partial })
  }

  /** run a command; resolves with its stdout+stderr once the sentinel lands */
  exec(command: string): Promise<string> {
    if (this.dead) return Promise.resolve('[terminal is not running]')
    const marker = `${STX}${++this.seq}`
    return new Promise<string>((resolve) => {
      const entry: TermEntry = { marker, capture: '', resolve, idleTimer: null, hardTimer: null }
      this.queue.push(entry)
      this.armTimers(entry)
      // echo the command so the UI shows what ran, then the sentinel line
      this.emit({ data: `❯ ${command}\n`, stream: 'system' })
      this.proc.stdin.write(`${command}\n`)
      // `$?` is true only if the command succeeded (works for native exes AND
      // cmdlets, unlike $LASTEXITCODE which is stale after a cmdlet) — so the
      // agent loop can tell a FAILED command from a successful one.
      this.proc.stdin.write(
        `Write-Output "${marker}:$(if($?){0}else{1}):$((Get-Location).Path)${ETX}"\n`
      )
    })
  }

  /**
   * Launch a long-lived command (a dev server) as its OWN detached process so
   * it never blocks the interactive shell's pipeline. Output still streams to
   * the terminal UI, tagged so it's clear it's the background task.
   */
  runBackground(command: string): string {
    if (this.dead) return '[terminal is not running]'
    this.emit({ data: `❯ [background] ${command}\n`, stream: 'system' })
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { cwd: this.cwd, windowsHide: true }
    )
    child.stdout.setEncoding('utf-8')
    child.stderr.setEncoding('utf-8')
    child.stdout.on('data', (d: string) => this.emit({ data: d, stream: 'stdout' }))
    child.stderr.on('data', (d: string) => this.emit({ data: d, stream: 'stderr' }))
    child.on('exit', (code) => {
      this.bgProcs.delete(child)
      this.emit({ data: `\n[background task exited (code ${code})]\n`, stream: 'system' })
    })
    this.bgProcs.add(child)
    return `Started in the background (PID ${child.pid ?? '?'}), streaming to the CRONUS terminal. Working directory: ${this.cwd}`
  }

  /** (re)arm the idle + hard timeouts for the front-of-queue command */
  private armTimers(entry: TermEntry): void {
    this.clearTimers(entry)
    entry.idleTimer = setTimeout(() => this.fireTimeout(entry, 'idle'), IDLE_TIMEOUT_MS)
    if (!entry.hardTimer) {
      entry.hardTimer = setTimeout(() => this.fireTimeout(entry, 'hard'), HARD_TIMEOUT_MS)
    }
  }

  private clearTimers(entry: TermEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    if (entry.hardTimer) clearTimeout(entry.hardTimer)
    entry.idleTimer = null
    entry.hardTimer = null
  }

  private fireTimeout(entry: TermEntry, kind: 'idle' | 'hard'): void {
    if (this.queue[0] !== entry) return
    this.clearTimers(entry)
    this.queue.shift()
    const secs = Math.round((kind === 'idle' ? IDLE_TIMEOUT_MS : HARD_TIMEOUT_MS) / 1000)
    entry.resolve(
      entry.capture +
        `\n[the command was killed — ${kind === 'idle' ? `no output for ${secs}s (looked stuck)` : `hit the ${secs}s ceiling`}. The terminal was restarted. For a long-lived process (a dev server), run it with background:true.]`
    )
    // a stuck command blocks the shell's stdin pipeline — kill so it respawns
    this.disposed = false
    try {
      this.proc.kill()
    } catch {
      /* already gone */
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      this.handleLine(line)
    }
  }

  private handleLine(raw: string): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const sentinel = line.indexOf(STX)
    if (sentinel !== -1 && line.includes(ETX)) {
      const payload = line.slice(sentinel + 1, line.indexOf(ETX))
      // payload = "<seq>:<0|1>:<cwd>" — middle field is 1 when the command failed
      const firstColon = payload.indexOf(':')
      const secondColon = payload.indexOf(':', firstColon + 1)
      const failed = payload.slice(firstColon + 1, secondColon) === '1'
      const cwd = payload.slice(secondColon + 1)
      if (cwd) this.cwd = cwd
      const entry = this.queue.shift()
      if (entry) {
        this.clearTimers(entry)
        // surface the non-zero exit so the model + the agent loop see the failure
        entry.resolve(failed ? `${entry.capture}\n[exit code 1 — the command FAILED]` : entry.capture)
      }
      // tell the UI the prompt is ready again (carries the new cwd)
      this.emit({ data: `${STX}${this.cwd}${ETX}`, stream: 'system' })
      return
    }
    const current = this.queue[0]
    if (current) {
      current.capture += line + '\n'
      this.armTimers(current) // output → not stuck, reset the idle timer
    }
    this.emit({ data: line + '\n', stream: 'stdout' })
  }

  private onStderr(chunk: string): void {
    const current = this.queue[0]
    if (current) {
      current.capture += chunk
      this.armTimers(current)
    }
    this.emit({ data: chunk, stream: 'stderr' })
  }

  dispose(): void {
    this.disposed = true
    for (const e of this.queue) {
      this.clearTimers(e)
      e.resolve(e.capture)
    }
    this.queue = []
    for (const child of this.bgProcs) {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
    }
    this.bgProcs.clear()
    try {
      this.proc.kill()
    } catch {
      /* already gone */
    }
  }
}
